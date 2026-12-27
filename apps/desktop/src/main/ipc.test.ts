import type { ModelReport } from './turn-model-comparison';
import { TurnStreamingResources } from './turn-streaming-resources';
import { SKILL_REQUEST_GUIDANCE } from '../chat-continuation';
import { RetryableActionRegistry } from './retryable-action';
import * as desktopControlModule from './desktop-control';
import { desktopControlActivity } from './desktop-control-activity';
import { describe, expect, it, vi } from 'vitest';
import { clampCodexEffort } from './codex-effort';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  IPC_CHANNELS,
  imageAttachmentDropInputSchema,
  type ImageAttachmentCapability,
  type ImageAttachmentDropResult,
  graphRenderInputSchema,
  graphGetInputSchema,
  graphSourcesInputSchema,
  graphSourceCheckInputSchema,
  graphMissionStartInputSchema,
  graphMissionResumeInputSchema,
  graphMissionUpdateInputSchema,
  graphMissionUpdateAgreementSchema,
  graphSourcePreviewInputSchema,
  graphCancelInputSchema,
  graphHistoryInputSchema,
  graphCompareInputSchema,
  graphReleaseInputSchema,
  anthropicConnectionCreateInputSchema,
  approvalResolveInputSchema,
  canvasViewSaveInputSchema,
  commandEnvelopeSchema,
  commandOutputPageInputSchema,
  commandOutputTailInputSchema,
  connectionIdSchema,
  emptyPayloadSchema,
  geminiConnectionCreateInputSchema,
  generatedImageRefSchema,
  shownImageRefSchema,
  goalControlInputSchema,
  goalResumeInputSchema,
  goalStartInputSchema,
  imageAttachmentPreviewInputSchema,
  imageAttachmentRemoveInputSchema,
  modelCatalogQueryInputSchema,
  modelCatalogSelectionSetInputSchema,
  openAIConnectionCreateInputSchema,
  openRouterConnectionCreateInputSchema,
  orcaRouterConnectionCreateInputSchema,
  permissionSetInputSchema,
  providerConnectionRateLimitLowerInputSchema,
  providerConnectionModelReleaseUpdateInputSchema,
  providerProfileConnectionCreateInputSchema,
  projectAssignTaskInputSchema,
  projectContextManifestGetInputSchema,
  projectContextManifestsListInputSchema,
  projectCreateInputSchema,
  projectFoldersListInputSchema,
  projectFoldersReplaceInputSchema,
  projectGetInputSchema,
  projectInstructionSetInputSchema,
  projectMemoriesListInputSchema,
  projectMemoryCreateInputSchema,
  projectMemoryUpdateInputSchema,
  projectReferenceAddInputSchema,
  projectReferencePickInputSchema,
  projectReferenceRemoveInputSchema,
  projectReferencesListInputSchema,
  projectReferenceUpdateInputSchema,
  projectUnassignTaskInputSchema,
  projectUpdateInputSchema,
  runtimeCodexEffortSetInputSchema,
  runtimeEffortSetInputSchema,
  runtimeFailureDiagnosticQuerySchema,
  runtimeModelSetInputSchema,
  runtimeSetInputSchema,
  sprintCoderPrePromptSetInputSchema,
  assistantPreferencesSetInputSchema,
  settingsProposalDecisionSchema,
  settingsProposalDismissSchema,
  createdSkillEnabledInputSchema,
  skillActivationPolicyInputSchema,
  skillExportInputSchema,
  createdSkillMutationInputSchema,
  taskSkillSelectionInputSchema,
  skillCatalogRequestSchema,
  taskArchivedInputSchema,
  taskCreateInputSchema,
  taskDraftInputSchema,
  taskGoalInputSchema,
  taskIdPayloadSchema,
  filePathPayloadSchema,
  fileSaveInputSchema,
  taskPinnedInputSchema,
  taskRenameInputSchema,
  teamHireWorkerInputSchema,
  teamModelSelectionGuidanceSetInputSchema,
  teamAutoContinueControlInputSchema,
  teamAutoContinueSettingSchema,
  teamUsageModeStateSchema,
  teamResumeMissionInputSchema,
  teamResumeExecutionInputSchema,
  teamResumeExecutionIntegrationInputSchema,
  teamContinuePastLimitInputSchema,
  teamEndAtLimitInputSchema,
  teamSwitchLimitRuleInputSchema,
  teamRetainedWorktreeRefSchema,
  teamRetainedWorktreeListInputSchema,
  teamPolicySchema,
  teamPolicyUpdateInputSchema,
  teamModelResearchSettingsSetInputSchema,
  teamConcurrencySettingsSetInputSchema,
  teamModelRestrictionSetInputSchema,
  teamSendMessageInputSchema,
  teamSubscriptionInputSchema,
  teamWorkerRefSchema,
  turnCancelInputSchema,
  turnQueueInputSchema,
  contextPreviewInputSchema,
  providerConnectionWebSearchEndpointUpdateInputSchema,
  webSearchEligibilityInputSchema,
  webSearchStartSchema,
  webSearchCancelSchema,
  modelSupplementStartSchema,
  modelSupplementCancelSchema,
  unstartedTaskSchema,
  turnStartInputSchema,
  turnSteerInputSchema,
  turnStopAndSendInputSchema,
  turnSubscriptionInputSchema,
  xAIConnectionCreateInputSchema,
  type EffectiveWorkspaceSet,
  type TurnProgress,
  type TurnEvent,
  type CodexModelOption,
  type ProviderModel,
  DEFAULT_ASSISTANT_PREFERENCES,
} from '@sprint-coder/contracts';
import { assistantPreferencesPromptContent } from './assistant-preferences-prompt';
import {
  confirmFullAccessOnce,
  commandPermissions,
  contextFragmentsForRuntime,
  cancelRuntimeWithFinalCleanup,
  fileEditTrackingKey,
  IpcRouter,
  authorizationTurnIsActive,
  countRequiredTeamWorkers,
  workerManagedCatalogOwner,
  isGraphMissionSessionTurn,
  invalidModelUserMessage,
  isCommittedProviderWorkspaceChange,
  isCommittedProviderWorkspaceMutation,
  isCompleteProviderWorkspaceRead,
  isTrustedIpcSender,
  leaderMcpCapabilities,
  leaderTurnTeamTools,
  listAvailableTeamRuntimeModels,
  shouldBlockProviderLeaderCompletion,
  providerWorkspaceToolsEligible,
  providerModelsForBuiltin,
  providerMessagesFromContext,
  providerMessagesForEgressPolicy,
  providerEventsWithSafeFailure,
  providerWorkspaceToolFailure,
  providerDisclosureRequiresExplicitApproval,
  autoPermissionDecisionSource,
  requireExplicitProviderCommandApproval,
  requiredTeamWorkerFailure,
  exportTurnFailureDiagnostic,
  shouldRetryProviderWithoutTools,
  shouldRetryEmptyOllamaToolRound,
  shouldFailRequiredTeamTurn,
  requiresHomeDirectoryConfirmation,
  protectedProjectFolderWarning,
  runBestEffortCancellation,
  sandboxProfileForToolAuthorization,
  shouldStartNextQueuedAfterCancel,
  resolveEffectiveWorkspaceRoot,
  verifyTurnWorkspaceIdentities,
  toolPermissionFacts,
  toPublicError,
} from './ipc';

import { ModelCatalogService } from './model-catalog-service';
import {
  canonicalizeProviderToolImage,
  ImageAttachmentValidationError,
} from './image-attachment-store';
import {
  AcceptanceEvidenceMissingError,
  ImageAttachmentAcceptanceError,
  ImageAttachmentLimitError,
  TeamConflictError,
} from './persistence';
import {
  buildImageAttachmentSelectionIdentity,
  buildProviderImageAttachmentSelectionIdentity,
  imageAttachmentSelectionIdentityDigest,
  validateProviderImageAttachmentCapabilitySnapshot,
  type ImageAttachmentRuntimeSnapshot,
} from './image-attachment-capability';
import { BUILTIN_CODEX_CONNECTION_ID } from './connection-identity';
import {
  ProviderVerificationRequiredError,
  ProviderVerificationService,
} from './provider-verification';
import { ExternalAcpError, ExternalAcpRuntime } from './external-acp-runtime';
import { EXTERNAL_ACP_AGENTS } from './external-acp-profile';
import { MainProviderRegistry } from './provider-runtime';
import { requiresTeamWorkersInput } from './team-tools';
import {
  TeamWorkspaceRepositoryError,
  teamWorkspaceRepositoryMessage,
} from './team-workspace-repository';
import { RetainedWorktreeError } from './team-retained-worktrees';
import { RuntimeFailureDiagnosticCollector } from '../runtime-host/runtime-failure-diagnostics';
import { secureLogger } from './secure-logger';
import { SPRINT_CODER_IDENTITY_PROMPT } from './context-ledger';
import { SkillSettingsError, skillSettingsPublicError } from './skill-settings-service';
import { SkillStoreError } from './skill-store';
import { CommandRunner, CommandRunnerError, prepareExecutionSpec } from './command-runner';
import { ManagedCodingHarness, READ_FILE_TOOL } from './provider-workspace-tools';
import type { RuntimeTeamMcpOption, RuntimeWorkspaceSet } from '../runtime-host/protocol';
import { ManagedCommandSessions } from './managed-command-sessions';
import { workspaceMutationBinding } from './path-guard';
import { ToolImageBridge } from './tool-image-bridge';
import {
  ToolAuthorizationDeniedError,
  ToolBroker,
  type ApprovalWaitObserver,
  type ToolAuthorizationDecision,
  type ToolAuthorizationRequest,
  type ToolAuthorizer,
  type ToolDispatchRequest,
} from './tool-broker';
import {
  ToolRegistry,
  createToolDefinition,
  createToolId,
  evaluatePermissionPolicy,
  createSessionGrant,
  expandAccessPreset,
  type AccessPreset,
  type Capability,
  type PermissionOperation,
  type ResourceSet,
  type SessionGrant,
} from '@sprint-coder/domain';
import { PermissionBroker } from './permission-broker';
import { AutoReviewer } from './auto-reviewer';
import { FileRevisionRegistry } from './file-revision';
import { ApprovalCoordinator, approvalFactsForTool } from './approval-coordinator';
import { WORKSPACE_CREATE_FILE_TOOL } from './workspace-patch-tool';
import { MANAGED_EXEC_COMMAND_TOOL, UPDATE_PLAN_TOOL } from './default-tools';
import {
  configureDesktopControlTeamCursors,
  markDesktopControlWorker,
  resetDesktopControlSessions,
} from './desktop-control-session';
import { ProviderEndpointPolicy } from './provider-endpoint-policy';
import { digestCanonical } from './context-compiler';
import * as compatibleClient from './openai-compatible-provider-client';
import { openAICompatibleChatCompletionRequest } from './openai-compatible-provider-client';
import sharp from 'sharp';

describe('file edit tracking identity', () => {
  it('deduplicates Windows relative paths that differ only by casing', () => {
    expect(fileEditTrackingKey('turn', 'root', 'Src/App.ts', 'win32')).toBe(
      fileEditTrackingKey('turn', 'root', 'src/app.ts', 'win32'),
    );
  });
});

describe('Provider Skill package failures', () => {
  it('preserves bounded public Skill validation details for the model', () => {
    expect(
      JSON.parse(
        providerWorkspaceToolFailure(
          new SkillSettingsError('INVALID_SKILL', 'skillId: Invalid input'),
        ),
      ),
    ).toEqual({
      ok: false,
      error: { code: 'INVALID_SKILL', message: 'skillId: Invalid input' },
    });

    const bounded = JSON.parse(
      providerWorkspaceToolFailure(new SkillSettingsError('INVALID_SKILL', 'x'.repeat(600))),
    ) as { error: { message: string } };
    expect(bounded.error.message.length).toBeLessThanOrEqual(500);
    expect(bounded.error.message.endsWith('…')).toBe(true);

    const redacted = providerWorkspaceToolFailure(
      new SkillSettingsError('INVALID_SKILL', 'token=FAKE_PRIVATE_CANARY'),
    );
    expect(redacted).not.toContain('FAKE_PRIVATE_CANARY');
  });

  it('hands a repeated-executable refusal to the provider so it can resend argv', () => {
    // The refusal must arrive as a tool result the model can act on, not as a Turn failure.
    expect(
      JSON.parse(
        providerWorkspaceToolFailure(
          new CommandRunnerError(
            'ARGV_REPEATS_EXECUTABLE',
            'argv must contain arguments only; the executable "tee" was repeated as argv[0] — resend without it.',
          ),
        ),
      ),
    ).toEqual({
      ok: false,
      error: {
        code: 'ARGV_REPEATS_EXECUTABLE',
        message:
          'argv must contain arguments only; the executable "tee" was repeated as argv[0] — resend without it.',
      },
    });
  });

  it('keeps unexpected validation failures generic', () => {
    const log = vi.spyOn(secureLogger, 'error').mockImplementation(() => undefined);
    try {
      const content = providerWorkspaceToolFailure(
        new Error('C:\\Users\\example\\private\\secret.txt token=FAKE_PRIVATE_CANARY'),
      );
      expect(content).toContain('Workspace tool execution failed');
      expect(content).not.toContain('secret.txt');
      expect(content).not.toContain('FAKE_PRIVATE_CANARY');
    } finally {
      log.mockRestore();
    }
  });
});

describe('tool authorization sandbox profiles', () => {
  it('records unsandboxed command runners as full so Task grants can be revalidated', () => {
    expect(sandboxProfileForToolAuthorization('command-runner', 'shell.execute')).toBe('full');
    expect(sandboxProfileForToolAuthorization('built-in', 'workspace.write')).toBe(
      'workspace-write',
    );
    expect(sandboxProfileForToolAuthorization('built-in', 'workspace.read')).toBe('read-only');
  });
});

describe('Codex selected Skill delivery', () => {
  const fragments = [
    {
      id: 'system',
      source: 'system' as const,
      trust: 'system' as const,
      authority: 'system' as const,
      content: SPRINT_CODER_IDENTITY_PROMPT,
    },
    {
      id: 'selected-skill',
      source: 'skill' as const,
      trust: 'user' as const,
      authority: 'user' as const,
      content: 'UNIQUE_SELECTED_SKILL_BODY',
    },
    {
      id: 'skill-catalog',
      source: 'background' as const,
      trust: 'assistant' as const,
      authority: 'none' as const,
      content: '{"schema":"sprint-coder.skill-catalog.v1","authority":"none"}',
    },
  ];

  it('removes selected Skill bodies from Codex application context only', () => {
    expect(contextFragmentsForRuntime('codex', fragments).map(({ id }) => id)).toEqual([
      'system',
      'skill-catalog',
    ]);
    expect(contextFragmentsForRuntime('claude', fragments)).toEqual(fragments);
    expect(
      contextFragmentsForRuntime('grok', fragments, new Set(['UNIQUE_SELECTED_SKILL_BODY'])),
    ).toEqual(fragments);
    expect(contextFragmentsForRuntime('provider', fragments)).toEqual(fragments);
    for (const runtime of ['codex', 'claude', 'grok', 'provider'] as const)
      expect(contextFragmentsForRuntime(runtime, fragments)[0]?.content).toBe(
        SPRINT_CODER_IDENTITY_PROMPT,
      );
  });
});

describe('Main runtime failure diagnostics', () => {
  function createRuntimeFailureHarness(
    diagnosticId = 'diagnostic-main-protocol',
    kind: 'codex' | 'grok' = 'codex',
  ) {
    const recordRuntimeFailureDiagnostic = vi.fn().mockReturnValue({ diagnosticId });
    const pushRuntimeStatus = vi.fn();
    const turnRuntimes = new Map([['turn-protocol', kind]]);
    const runtimeDiagnosticContextByTurn = new Map([
      ['turn-protocol', { startedAtMs: Date.now() - 10, runtimeKind: kind, teamMcpEnabled: true }],
    ]);
    let activeTurnId: string | null = 'turn-protocol';
    const finishAndAdvance = vi.fn((_taskId: string, turnId: string) => {
      turnRuntimes.delete(turnId);
      runtimeDiagnosticContextByTurn.delete(turnId);
      activeTurnId = null;
    });
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      mailbox: {
        run: vi.fn((_taskId: string, action: () => unknown) => Promise.resolve(action())),
      },
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes,
      turnLogCategoryByTurn: new Map([['turn-protocol', 'chat']]),
      turnLogStartedAtByTurn: new Map([['turn-protocol', Date.now() - 10]]),
      turnLogRuntimeByTurn: new Map([
        ['turn-protocol', { runtime: kind, provider: kind === 'grok' ? 'xai' : 'openai' }],
      ]),
      runtimeDiagnosticContextByTurn,
      attachmentCustodyByTurn: new Map(),
      persistence: {
        getActiveTurnId: vi.fn(() => activeTurnId),
        recordRuntimeFailureDiagnostic,
      },
      pushRuntimeStatus,
      finishAndAdvance,
    });
    return {
      router,
      probe: router as unknown as {
        handleRuntimeFailure(
          kind: 'codex' | 'grok',
          taskId: string,
          turnId: string,
          error: { code: string; userMessage: string; retryable: boolean },
          diagnostic?: ReturnType<RuntimeFailureDiagnosticCollector['snapshot']>,
          mainFailure?: unknown,
        ): void;
      },
      recordRuntimeFailureDiagnostic,
      pushRuntimeStatus,
      finishAndAdvance,
      dropTransientRuntime: () => turnRuntimes.delete('turn-protocol'),
    };
  }

  it.each(['codex', 'grok'] as const)(
    'persists the %s fallback protocol diagnostic and relays its id',
    async (kind) => {
      const harness = createRuntimeFailureHarness('diagnostic-main-protocol', kind);
      const log = vi.spyOn(secureLogger, 'error');

      harness.probe.handleRuntimeFailure(kind, 'task-protocol', 'turn-protocol', {
        code: 'RUNTIME_PROTOCOL_ERROR',
        userMessage: 'safe public message',
        retryable: true,
      });

      await vi.waitFor(() => expect(harness.finishAndAdvance).toHaveBeenCalledOnce());
      expect(harness.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
      expect(harness.recordRuntimeFailureDiagnostic).toHaveBeenCalledWith(
        'task-protocol',
        'turn-protocol',
        expect.objectContaining({
          runtimeKind: kind,
          failureStage: 'protocol_error',
          teamMcp: { enabled: true, status: 'configured' },
        }),
      );
      expect(harness.pushRuntimeStatus).toHaveBeenCalledWith(
        expect.objectContaining({ diagnosticId: 'diagnostic-main-protocol' }),
      );
      expect(log).toHaveBeenCalledWith(
        'Runtime failed',
        expect.objectContaining({ diagnosticId: 'diagnostic-main-protocol' }),
        expect.objectContaining({
          category: 'chat',
          event: 'turn.runtime.failed',
          taskId: 'task-protocol',
          turnId: 'turn-protocol',
          status: 'failed',
        }),
      );
      expect(harness.finishAndAdvance).toHaveBeenCalledWith(
        'task-protocol',
        'turn-protocol',
        'failed',
        undefined,
        'cli_failed',
      );
      log.mockRestore();
    },
  );

  it('keeps adapter diagnostics and does not invent diagnostics for non-protocol failures', async () => {
    const existing = new RuntimeFailureDiagnosticCollector(
      'codex',
      '0.2.3',
      'codex 1.2.3',
      false,
    ).snapshot('protocol_error');
    const existingHarness = createRuntimeFailureHarness(existing.diagnosticId);
    existingHarness.probe.handleRuntimeFailure(
      'codex',
      'task-protocol',
      'turn-protocol',
      { code: 'RUNTIME_PROTOCOL_ERROR', userMessage: 'safe', retryable: true },
      existing,
    );
    await vi.waitFor(() => expect(existingHarness.finishAndAdvance).toHaveBeenCalledOnce());
    expect(existingHarness.recordRuntimeFailureDiagnostic).toHaveBeenCalledWith(
      'task-protocol',
      'turn-protocol',
      existing,
    );

    const nonProtocolHarness = createRuntimeFailureHarness();
    nonProtocolHarness.probe.handleRuntimeFailure('codex', 'task-protocol', 'turn-protocol', {
      code: 'RUNTIME_FAILED',
      userMessage: 'safe',
      retryable: true,
    });
    await vi.waitFor(() => expect(nonProtocolHarness.finishAndAdvance).toHaveBeenCalledOnce());
    expect(nonProtocolHarness.recordRuntimeFailureDiagnostic).not.toHaveBeenCalled();
    expect(nonProtocolHarness.pushRuntimeStatus).toHaveBeenCalledWith(
      expect.objectContaining({ diagnosticId: null }),
    );
  });

  it('uses Main history only for an exact leader turn without an adapter diagnostic', () => {
    const input = { taskId: 'task-1', turnId: 'turn-1' };
    const getMainTurnFailure = vi.fn(() => 'team_workers_missing' as const);
    const db = { getRuntimeFailureDiagnostic: () => null, getMainTurnFailure };
    expect(exportTurnFailureDiagnostic(db, { taskId: input.taskId })).toBeNull();
    expect(exportTurnFailureDiagnostic(db, { ...input, workerOnly: true })).toBeNull();
    expect(exportTurnFailureDiagnostic(db, { ...input, diagnosticId: 'other' })).toBeNull();
    const adapter = {
      ...new RuntimeFailureDiagnosticCollector('codex', '0.2.3', null, true).snapshot(
        'protocol_error',
      ),
      ...input,
    };
    expect(
      exportTurnFailureDiagnostic({ ...db, getRuntimeFailureDiagnostic: () => adapter }, input),
    ).toBe(JSON.stringify(adapter, null, 2));
    expect(getMainTurnFailure).not.toHaveBeenCalled();
    expect(exportTurnFailureDiagnostic(db, input)).toBe(
      JSON.stringify(
        { source: 'main', stage: 'team_completion', reasonCode: 'team_workers_missing' },
        null,
        2,
      ),
    );
    expect(getMainTurnFailure).toHaveBeenCalledWith(input.taskId, input.turnId);
    expect(
      exportTurnFailureDiagnostic({ ...db, getMainTurnFailure: () => 'cli_failed' }, input),
    ).toContain('runtime_failed_unknown');
    expect(
      exportTurnFailureDiagnostic({ ...db, getMainTurnFailure: () => null }, input),
    ).toBeNull();
  });

  it('rejects mismatched adapter diagnostics without falling back to Main', () => {
    const input = { taskId: 'task-1', turnId: 'turn-1' };
    const adapter = {
      ...new RuntimeFailureDiagnosticCollector('codex', '0.2.3', null, true).snapshot(
        'abnormal_exit',
      ),
      ...input,
    };
    const worker = { ...adapter, attemptId: 'attempt-1' };
    const getMainTurnFailure = vi.fn(() => 'team_workers_missing' as const);
    const db = { getRuntimeFailureDiagnostic: () => adapter, getMainTurnFailure };
    expect(exportTurnFailureDiagnostic(db, { ...input, taskId: 'task-2' })).toBeNull();
    expect(exportTurnFailureDiagnostic(db, { ...input, turnId: 'turn-2' })).toBeNull();
    expect(exportTurnFailureDiagnostic(db, { ...input, diagnosticId: 'other' })).toBeNull();
    expect(exportTurnFailureDiagnostic(db, { ...input, workerOnly: true })).toBeNull();
    const workerDb = { ...db, getRuntimeFailureDiagnostic: () => worker };
    expect(exportTurnFailureDiagnostic(workerDb, input)).toBeNull();
    expect(
      exportTurnFailureDiagnostic(workerDb, {
        ...input,
        workerOnly: true,
        diagnosticId: worker.diagnosticId,
      }),
    ).toBe(JSON.stringify(worker, null, 2));
    expect(getMainTurnFailure).not.toHaveBeenCalled();
  });

  it('keeps untrusted failure context out of storage and finishes even if the diagnostic write fails', async () => {
    const harness = createRuntimeFailureHarness();
    const marker = 'SYNTHETIC_SECRET_1632';
    harness.recordRuntimeFailureDiagnostic.mockImplementationOnce(() => {
      throw new Error('fixture unavailable');
    });
    harness.probe.handleRuntimeFailure(
      'codex',
      'task-protocol',
      'turn-protocol',
      { code: 'RUNTIME_PROTOCOL_ERROR', userMessage: marker, retryable: true },
      undefined,
      {
        reasonCode: 'team_workers_missing',
        prompt: marker,
        response: marker,
        argv: [marker],
        env: { KEY: marker },
        error: marker,
      },
    );
    await vi.waitFor(() => expect(harness.finishAndAdvance).toHaveBeenCalledOnce());
    expect(harness.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
    expect(JSON.stringify(harness.recordRuntimeFailureDiagnostic.mock.calls)).not.toContain(marker);
    expect(harness.finishAndAdvance).toHaveBeenCalledWith(
      'task-protocol',
      'turn-protocol',
      'failed',
      undefined,
      'cli_failed',
    );
    expect(harness.pushRuntimeStatus).toHaveBeenCalledWith(
      expect.objectContaining({ diagnosticId: null }),
    );
  });

  it('records the Team completion failure on the owning turn without a CLI diagnostic', async () => {
    const harness = createRuntimeFailureHarness();
    Object.assign(harness.router, {
      teamRequiredTurns: new Set(['turn-protocol']),
      teamCoordinator: {
        get: () => null,
        listWorkerStops: () => [],
        workspaceRefusalSince: () => null,
      },
    });
    Object.assign(harness.router['persistence']!, {
      getTurnCreatedAt: () => new Date().toISOString(),
    });
    const probe = harness.router as unknown as {
      completeCanonicalTeamTurn(kind: 'codex', task: string, turn: string): Promise<string>;
    };
    expect(await probe.completeCanonicalTeamTurn('codex', 'task-protocol', 'turn-protocol')).toBe(
      'failed',
    );
    await vi.waitFor(() =>
      expect(harness.finishAndAdvance).toHaveBeenCalledWith(
        'task-protocol',
        'turn-protocol',
        'failed',
        undefined,
        'team_workers_missing',
      ),
    );
    expect(harness.recordRuntimeFailureDiagnostic).not.toHaveBeenCalled();
  });

  it('ignores a duplicate protocol failure after the Turn is terminalized', async () => {
    const harness = createRuntimeFailureHarness();
    const error = {
      code: 'RUNTIME_PROTOCOL_ERROR',
      userMessage: 'safe',
      retryable: true,
    };

    harness.probe.handleRuntimeFailure('codex', 'task-protocol', 'turn-protocol', error);
    await vi.waitFor(() => expect(harness.finishAndAdvance).toHaveBeenCalledOnce());
    harness.probe.handleRuntimeFailure('codex', 'task-protocol', 'turn-protocol', error);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(harness.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
    expect(harness.finishAndAdvance).toHaveBeenCalledOnce();
  });

  it('persists a late protocol diagnostic while the durable Turn is still active', async () => {
    const harness = createRuntimeFailureHarness('diagnostic-late-protocol');
    harness.dropTransientRuntime();

    harness.probe.handleRuntimeFailure('codex', 'task-protocol', 'turn-protocol', {
      code: 'RUNTIME_PROTOCOL_ERROR',
      userMessage: 'safe',
      retryable: true,
    });

    await vi.waitFor(() => expect(harness.finishAndAdvance).toHaveBeenCalledOnce());
    expect(harness.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
    expect(harness.pushRuntimeStatus).toHaveBeenCalledWith(
      expect.objectContaining({ diagnosticId: 'diagnostic-late-protocol' }),
    );
  });

  it.each(['missing catalog entry', 'rejected bridge attachment'] as const)(
    'terminalizes a Codex Turn when auxiliary MCP binding has a %s',
    async (failure) => {
      const harness = createRuntimeFailureHarness();
      const effect = vi.fn(async () => ({ queued: true }));
      const managed = new ManagedCodingHarness({
        workspaceFor: () => null,
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: () => ({ decision: 'allow', reason: 'synthetic', beforeExecute: () => true }),
        auxiliary: {
          projectMemoryTarget: () => ({ projectId: 'project-protocol', projectName: 'Synthetic' }),
          queueProjectMemory: effect,
          installSkill: effect,
          activateSkill: effect,
        },
      });
      const snapshot = managed.startTurn(
        { taskId: 'task-protocol', turnId: 'turn-protocol', workspaceId: null, policyEpoch: 1 },
        'codex',
        failure === 'missing catalog entry' ? {} : { projectMemory: true },
      );
      const unregister = vi.fn();
      const attachManagedTools = vi.fn(() => false);
      Object.assign(harness.router, { teamMcpBridge: { unregister, attachManagedTools } });
      const bind = Reflect.get(IpcRouter.prototype, 'bindCodexAuxiliaryMcpTools') as (
        this: typeof harness.router,
        taskId: string,
        turnId: string,
        teamMcp: RuntimeTeamMcpOption,
        catalog: typeof snapshot,
      ) => RuntimeTeamMcpOption | null;
      const teamMcp: RuntimeTeamMcpOption = {
        socketPath: 'synthetic-socket',
        token: 'synthetic-token',
        guidance: '',
        toolNames: ['project_memory_remember'],
      };
      expect(
        bind.call(harness.router, 'task-protocol', 'turn-protocol', teamMcp, snapshot),
      ).toBeNull();
      expect(unregister).toHaveBeenCalledWith('turn-protocol');
      expect(attachManagedTools).toHaveBeenCalledTimes(failure === 'missing catalog entry' ? 0 : 1);
      await vi.waitFor(() => expect(harness.finishAndAdvance).toHaveBeenCalledOnce());
      expect(harness.finishAndAdvance).toHaveBeenCalledWith(
        'task-protocol',
        'turn-protocol',
        'failed',
        undefined,
        'cli_failed',
      );
      expect(effect).not.toHaveBeenCalled();
      await managed.dispose();
    },
  );
});

describe('built-in subscription model capabilities', () => {
  it('pages fallback candidates within the catalog limit and preserves the allowlist', () => {
    const runtimeMetadata = { value: true, source: 'runtime_metadata' as const };
    const catalog = new ModelCatalogService();
    const claudeModels: ProviderModel[] = Array.from({ length: 101 }, (_, index) => ({
      connectionId: 'builtin:claude-cli',
      providerId: 'anthropic',
      modelId: `claude-${String(index).padStart(3, '0')}`,
      displayName: `Claude ${index}`,
      available: true,
      availabilityCheckedAt: '2026-08-09T00:00:00.000Z',
      contextWindow: { value: null, source: 'unknown' },
      maxOutputTokens: { value: null, source: 'unknown' },
      toolCalling: runtimeMetadata,
      structuredOutput: runtimeMetadata,
      multimodalInput: runtimeMetadata,
      reasoning: runtimeMetadata,
    }));
    const codexModels: ProviderModel[] = [
      {
        connectionId: 'builtin:codex-cli',
        providerId: 'openai',
        modelId: 'gpt-test',
        displayName: 'GPT Test',
        available: true,
        availabilityCheckedAt: '2026-08-09T00:00:00.000Z',
        contextWindow: { value: null, source: 'unknown' },
        maxOutputTokens: { value: null, source: 'unknown' },
        toolCalling: runtimeMetadata,
        structuredOutput: runtimeMetadata,
        multimodalInput: runtimeMetadata,
        reasoning: runtimeMetadata,
      },
      {
        connectionId: 'builtin:codex-cli',
        providerId: 'openai',
        modelId: 'gpt-excluded',
        displayName: 'GPT Excluded',
        available: true,
        availabilityCheckedAt: '2026-08-09T00:00:00.000Z',
        contextWindow: { value: null, source: 'unknown' },
        maxOutputTokens: { value: null, source: 'unknown' },
        toolCalling: runtimeMetadata,
        structuredOutput: runtimeMetadata,
        multimodalInput: runtimeMetadata,
        reasoning: runtimeMetadata,
      },
    ];
    const allowed = new Set(
      [...claudeModels, codexModels[0]!].map(
        ({ connectionId, providerId, modelId }) =>
          `${connectionId}\u0000${providerId}\u0000${modelId}`,
      ),
    );
    catalog.replaceCatalog([...claudeModels, ...codexModels]);

    const candidates = listAvailableTeamRuntimeModels(catalog, 'task-1', allowed);

    expect(candidates).toHaveLength(102);
    expect(candidates.some(({ modelId }) => modelId === 'gpt-test')).toBe(true);
    expect(candidates.some(({ modelId }) => modelId === 'gpt-excluded')).toBe(false);
  });

  it('preserves CLI and curated capability evidence in the shared model catalog', () => {
    const runtimeMetadata = { value: true, source: 'runtime_metadata' as const };
    const models: CodexModelOption[] = [
      {
        id: 'gpt-test',
        displayName: 'GPT Test',
        description: '',
        capabilities: {
          toolCalling: runtimeMetadata,
          structuredOutput: runtimeMetadata,
          multimodalInput: runtimeMetadata,
          reasoning: runtimeMetadata,
        },
      },
    ];

    const builtinModels = providerModelsForBuiltin(
      'builtin:codex-cli',
      'Codex CLI',
      'openai',
      models,
      true,
      '2026-08-09T00:00:00.000Z',
    );
    expect(builtinModels[0]).toMatchObject({
      toolCalling: runtimeMetadata,
      structuredOutput: runtimeMetadata,
      multimodalInput: runtimeMetadata,
      reasoning: runtimeMetadata,
    });

    const catalog = new ModelCatalogService();
    catalog.replaceCatalog(builtinModels, new Map([['builtin:codex-cli', 'subscription']]));
    expect(
      catalog.query({
        taskId: 'task-1',
        text: '',
        connectionIds: [],
        providerIds: [],
        accessTypes: ['subscription'],
        capabilities: ['toolCalling', 'structuredOutput', 'multimodalInput', 'reasoning'],
        availableOnly: true,
        cursor: null,
        limit: 10,
      }).items,
    ).toHaveLength(1);
  });
});

describe('Turn cancellation boundary', () => {
  it('continues after a runtime stop cannot be confirmed', async () => {
    const onFailure = vi.fn();
    const finalize = vi.fn();

    const stopped = await runBestEffortCancellation(async () => {
      throw new Error('runtime host exited before stop acknowledgement');
    }, onFailure);
    finalize();

    expect(stopped).toBe(false);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(finalize).toHaveBeenCalledOnce();
  });

  it.each(
    ['codex', 'claude', 'grok'].flatMap((kind) => [
      { kind, runtimeFails: false, commandFails: true },
      { kind, runtimeFails: true, commandFails: false },
      { kind, runtimeFails: true, commandFails: true },
    ]),
  )(
    'scopes stop failure quarantine for $kind (runtime=$runtimeFails, command=$commandFails)',
    async ({ kind, runtimeFails, commandFails }) => {
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      const runtimeKinds = new Set<string>();
      const tasks = new Set<string>();
      Object.assign(router, {
        canceledRuntimeTurns: new Set<string>(),
        turnRuntimes: new Map([['turn-1', kind]]),
        runtimeCancelActions: new RetryableActionRegistry(),
        pendingTaskTitles: new Map(),
        runtimeFor: () => ({
          cancel: async () => {
            if (runtimeFails) throw new Error('runtime stop unconfirmed');
          },
        }),
        managedCodingHarness: {
          cancelTurn: async () => {
            if (commandFails) throw new Error('command stop unconfirmed');
          },
        },
        detachCanceledTurnBookkeeping: () => undefined,
        releaseTurnAttachmentCustody: async () => undefined,
        quarantinedRuntimeKinds: runtimeKinds,
        quarantinedRuntimeTasks: tasks,
        teamCoordinator: { revokePendingHires: () => undefined },
      });
      const cancel = Reflect.get(IpcRouter.prototype, 'cancelRuntime') as (
        taskId: string,
        turnId: string,
      ) => Promise<boolean>;
      expect(await cancel.call(router, 'task-1', 'turn-1')).toBe(false);
      expect([...tasks]).toEqual(['task-1']);
      expect([...runtimeKinds]).toEqual(runtimeFails ? [kind] : []);
    },
  );

  it('retains both cancellation failures for diagnosis', async () => {
    const runtime = new Error('runtime stop');
    const commands = new Error('command stop');
    const outcome = cancelRuntimeWithFinalCleanup(
      async () => {
        throw runtime;
      },
      async () => undefined,
      async () => {
        throw commands;
      },
    ).catch((error: unknown) => error);
    await expect(outcome).resolves.toMatchObject({ errors: [runtime, commands] });
  });

  it('keeps queued input dormant when Team stop-all cancels its Leader', () => {
    expect(shouldStartNextQueuedAfterCancel(false, true, true)).toBe(false);
    expect(shouldStartNextQueuedAfterCancel(undefined, true, true)).toBe(true);
  });
});

describe('Project home-directory confirmation', () => {
  const home = join(dirname(process.cwd()), 'home-owner');

  it('requires confirmation for the home directory and any selected ancestor', () => {
    expect(requiresHomeDirectoryConfirmation(home, home)).toBe(true);
    expect(requiresHomeDirectoryConfirmation(dirname(home), home)).toBe(true);
  });

  it('does not warn for a child or path-component sibling of home', () => {
    expect(requiresHomeDirectoryConfirmation(join(home, 'project'), home)).toBe(false);
    expect(requiresHomeDirectoryConfirmation(`${home}-other`, home)).toBe(false);
  });
});

describe('Project protected-folder warning (issue #830)', () => {
  it('explains Full access for an AppData folder', () => {
    const appDataFolder = join(dirname(process.cwd()), 'AppData', 'Local', 'Temp', 'my-app');
    const warning = protectedProjectFolderWarning([appDataFolder]);
    expect(warning?.message).toContain('保護された場所');
    expect(warning?.detail).toContain(appDataFolder);
    expect(warning?.detail).toContain('AppData');
    expect(warning?.detail).toContain(
      'フルアクセスでは、アプリのデータやOSのフォルダーも確認なしで読み書きできます。認証情報や署名鍵などは引き続き保護されます',
    );
  });

  it('does not warn for an ordinary project folder', () => {
    expect(protectedProjectFolderWarning([join(dirname(process.cwd()), 'my-app')])).toBeNull();
  });

  // Issue #838: a folder protected only because it has the name of a protected folder that could
  // not be located says so.
  it('says when the protected folder could not be located and a folder of its name is protected', async () => {
    // Windows temp lives under AppData, which is itself protected, so use the checkout there.
    const base = process.platform === 'win32' ? process.cwd() : tmpdir();
    const root = await realpath(await mkdtemp(join(base, '.sprint-coder-ipc-protected-')));
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      const home = join(root, 'home');
      const credentialRoot = join(home, '.aws');
      const loopBack = join(home, '.aws-loop');
      await mkdir(credentialRoot, { recursive: true });
      // `.aws` becomes a link loop through `.aws-loop`, so where it leads cannot be found.
      await symlink(credentialRoot, loopBack, linkType);
      await rmdir(credentialRoot);
      await symlink(loopBack, credentialRoot, linkType);
      const lookalike = join(root, 'elsewhere', '.aws', 'project');
      await mkdir(lookalike, { recursive: true });
      const ordinaryCredential = join(root, 'elsewhere', 'keys', '.ssh');
      await mkdir(ordinaryCredential, { recursive: true });
      process.env[homeVariable] = home;
      const sentence =
        '保護フォルダーの実際の場所を特定できず、同じ名前のフォルダーを保護しています';
      expect(protectedProjectFolderWarning([lookalike])?.detail).toContain(
        `・${lookalike}（認証情報を置くフォルダー。${sentence}）`,
      );
      // A folder protected by its own name, not by a guess, does not carry the sentence.
      const located = protectedProjectFolderWarning([ordinaryCredential])?.detail;
      expect(located).toContain(`・${ordinaryCredential}（認証情報を置くフォルダー）`);
      expect(located).not.toContain(sentence);
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Full Access confirmation', () => {
  it('asks existing users once on the next explicit Full selection, even with the previous database acknowledgement', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'sc-risk-'));
    const persistence = {
      hasAcknowledgedFullAccessRisk: () => true,
      acknowledgeFullAccessRisk: vi.fn(),
    };
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    try {
      await expect(confirmFullAccessOnce(persistence, confirm, profile)).rejects.toThrow();
      await confirmFullAccessOnce(persistence, confirm, profile);
      await confirmFullAccessOnce(persistence, confirm, profile);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(persistence.acknowledgeFullAccessRisk).toHaveBeenCalledOnce();
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
  it('asks once and remembers the confirmation for later Tasks', async () => {
    let acknowledged = false;
    const persistence = {
      hasAcknowledgedFullAccessRisk: vi.fn(() => acknowledged),
      acknowledgeFullAccessRisk: vi.fn(() => {
        acknowledged = true;
      }),
    };
    const confirm = vi.fn().mockResolvedValue(true);

    await confirmFullAccessOnce(persistence, confirm);
    await confirmFullAccessOnce(persistence, confirm);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(persistence.acknowledgeFullAccessRisk).toHaveBeenCalledTimes(1);
  });

  it('does not remember a declined confirmation', async () => {
    const persistence = {
      hasAcknowledgedFullAccessRisk: vi.fn().mockReturnValue(false),
      acknowledgeFullAccessRisk: vi.fn(),
    };

    await expect(
      confirmFullAccessOnce(persistence, vi.fn().mockResolvedValue(false)),
    ).rejects.toThrow();
    expect(persistence.acknowledgeFullAccessRisk).not.toHaveBeenCalled();
  });
});

describe('image attachment public errors', () => {
  it('keeps validation errors actionable without leaking selected paths', () => {
    const error = new ImageAttachmentValidationError('invalid_image');
    Object.assign(error, { selectedPath: '/Users/private/secret.png' });
    const result = toPublicError(error);
    expect(result).toEqual({
      code: 'INVALID_REQUEST',
      userMessage: 'PNG・JPEG・WebPの静止画像を選んでください。',
      retryable: false,
    });
    expect(JSON.stringify(result)).not.toContain('/Users/private');
  });

  it('maps count and aggregate limits to a fixed non-retryable message', () => {
    expect(toPublicError(new ImageAttachmentLimitError('internal aggregate details'))).toEqual({
      code: 'INVALID_REQUEST',
      userMessage: '画像は4枚まで、合計16MB以下にしてください。',
      retryable: false,
    });
  });

  it('maps acceptance races and unsupported runtimes without leaking custody details', () => {
    expect(toPublicError(new ImageAttachmentAcceptanceError('unsupported'))).toEqual({
      code: 'INVALID_REQUEST',
      userMessage: '選択中の接続またはモデルでは画像添付を送信できません。',
      retryable: false,
    });
    expect(toPublicError(new ImageAttachmentAcceptanceError('stale'))).toEqual({
      code: 'INVALID_REQUEST',
      userMessage: '画像添付の状態が変わりました。最新の一覧を確認してください。',
      retryable: false,
    });
  });

  it.each(['stop_unconfirmed', 'runtime_quarantined'])(
    'keeps restart guidance at the public image send boundary for %s',
    (code) => {
      expect(toPublicError(new ExternalAcpError(code))).toMatchObject({
        code: 'RUNTIME_STOP_UNCONFIRMED',
        userMessage: expect.stringContaining('アプリを再起動'),
        retryable: false,
      });
    },
  );
});

it('preserves the fixed workspace Git guidance at the public IPC boundary', () => {
  const reason = 'workspace_no_commit';
  const error = new TeamWorkspaceRepositoryError(reason, {
    cause: new Error('raw local Git diagnostics'),
  });
  expect(toPublicError(error)).toEqual({
    code: 'INVALID_REQUEST',
    userMessage: teamWorkspaceRepositoryMessage(reason),
    retryable: false,
  });
});

describe('retained worktree public errors (issue #544)', () => {
  it('shows why a retained worktree was refused in its own Japanese words', () => {
    expect(
      toPublicError(new RetainedWorktreeError('この実行はまだ終わっていないため破棄できません。')),
    ).toEqual({
      code: 'INVALID_REQUEST',
      userMessage: 'この実行はまだ終わっていないため破棄できません。',
      retryable: false,
    });
    expect(toPublicError(new RetainedWorktreeError('使用中です。', true))).toMatchObject({
      retryable: true,
    });
    // A Git message spread over lines is flattened and clipped like every public message.
    const clipped = toPublicError(
      new RetainedWorktreeError(`破棄できませんでした:\n${'x'.repeat(600)}`),
    );
    expect(clipped.userMessage).toHaveLength(500);
    expect(clipped.userMessage).not.toContain('\n');
  });
});

describe('Skill package public errors', () => {
  it.each([
    ['NAME_EXISTS', 'OPERATION_CONFLICT', '同名のSkillが既に存在します。'],
    ['AUTO_SELECTION_LIMIT', 'OPERATION_CONFLICT', '自動選択を許可できるSkillは最大32件です。'],
    ['EXPORT_EXISTS', 'OPERATION_CONFLICT', '書き出し先に同名のフォルダーがあります。'],
    ['NOT_FOUND', 'NOT_FOUND', 'Skillが見つかりません。'],
    ['UNSAFE_SOURCE', 'FORBIDDEN', 'Skillの保存場所に安全にアクセスできません。'],
    ['SOURCE_CHANGED', 'OPERATION_CONFLICT', '確認後にSkillが変更されました。'],
    ['CONFLICT', 'OPERATION_CONFLICT', '現在の状態ではSkillの操作を完了できませんでした。'],
  ] as const)('maps %s to a safe operation reason', (reason, code, userMessage) => {
    const error = new SkillStoreError(reason, 'C:/private/location');
    expect(toPublicError(skillSettingsPublicError(error))).toMatchObject({ code, userMessage });
  });

  it('clips actionable validation details to the public message limit', () => {
    const result = toPublicError(new SkillSettingsError('INVALID_SKILL', 'x'.repeat(600)));

    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.userMessage).toHaveLength(500);
    expect(result.userMessage.endsWith('…')).toBe(true);
    expect(result.retryable).toBe(false);
  });
});

describe('Main image attachment dispatch boundary', () => {
  it('passes canonical accepted bytes through custody and exact Runtime preparation, then releases', async () => {
    const taskId = 'task-image-main';
    const turnId = 'turn-image-main';
    const selection = {
      taskId,
      runtimeKind: 'codex' as const,
      model: 'gpt-5',
      modelSelection: {
        connectionId: BUILTIN_CODEX_CONNECTION_ID,
        requestedProvider: 'openai',
        requestedModel: 'gpt-5',
      },
    };
    const snapshot: ImageAttachmentRuntimeSnapshot = {
      runtimeKind: 'codex',
      available: true,
      readiness: 'ready',
      runtimeInstanceId: 'runtime-image-main',
      readinessRevision: 7,
      catalogRevision: 'catalog-image-main',
      modelIds: ['gpt-5'],
      capturedAtMs: Date.now(),
    };
    const identity = buildImageAttachmentSelectionIdentity(selection, snapshot)!;
    const selectionIdentity = imageAttachmentSelectionIdentityDigest(identity);
    const bytes = Buffer.from('canonical-image');
    const attachment = {
      id: 'attachment-image-main',
      fileName: 'image.png',
      mimeType: 'image/png' as const,
      byteLength: bytes.byteLength,
      sha256: 'a'.repeat(64),
      bytes,
      createdAt: '2026-08-05T00:00:00.000Z',
    };
    const lease = Object.freeze({
      turnId,
      operationId: 'custody-image-main',
      manifest: Object.freeze([
        {
          id: attachment.id,
          mimeType: attachment.mimeType,
          byteLength: attachment.byteLength,
          sha256: attachment.sha256,
        },
      ]),
      manifestDigest: 'b'.repeat(64),
      paths: Object.freeze(['/private/custody/001.png']),
    });
    const prepareCustody = vi.fn().mockResolvedValue(lease);
    const releaseCustody = vi.fn().mockResolvedValue(true);
    const prepareRuntime = vi.fn().mockResolvedValue(
      Object.freeze({
        runtimeInstanceId: snapshot.runtimeInstanceId,
        taskId,
        turnId,
        operationId: 'runtime-operation-image-main',
        selectionIdentity,
        manifestDigest: lease.manifestDigest,
        decodedByteLength: attachment.byteLength,
      }),
    );
    const current = {
      runtimeKind: 'codex' as const,
      runtimeInstanceId: snapshot.runtimeInstanceId,
      readinessRevision: snapshot.readinessRevision,
      catalogRevision: snapshot.catalogRevision,
    };
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      persistence: {
        getAcceptedImageAttachments: vi.fn().mockReturnValue([attachment]),
        getImageAttachmentAcceptanceSelection: vi.fn().mockReturnValue(selection),
      },
      codexRuntime: {
        captureImageAttachmentCapability: vi.fn().mockResolvedValue(snapshot),
        currentImageAttachmentCapability: vi.fn().mockReturnValue(current),
        prepareImageAttachments: prepareRuntime,
      },
      attachmentCustodyStore: { prepare: prepareCustody, release: releaseCustody },
      attachmentCapabilityByTurn: new Map([
        [turnId, Object.freeze({ kind: 'codex_cli', snapshot, selectionIdentity })],
      ]),
      attachmentCustodyByTurn: new Map(),
      turnRuntimes: new Map([[turnId, 'codex']]),
    });
    const probe = router as unknown as {
      prepareTurnImageAttachments(
        started: unknown,
        kind: 'codex',
      ): Promise<{
        receipt: { selectionIdentity: string };
        manifestDigest: string;
        byteCount: number;
      }>;
      releaseTurnAttachmentCustody(turnId: string): Promise<void>;
    };
    const started = { turnId, event: { taskId } };

    const prepared = await probe.prepareTurnImageAttachments(started, 'codex');

    expect(prepareCustody).toHaveBeenCalledWith({
      turnId,
      attachments: [
        {
          id: attachment.id,
          mimeType: attachment.mimeType,
          byteLength: attachment.byteLength,
          sha256: attachment.sha256,
          bytes,
        },
      ],
    });
    expect(prepareRuntime).toHaveBeenCalledWith({
      taskId,
      turnId,
      selectionIdentity,
      manifest: lease.manifest,
      paths: lease.paths,
      manifestDigest: lease.manifestDigest,
    });
    expect(prepared).toMatchObject({
      receipt: { selectionIdentity },
      manifestDigest: lease.manifestDigest,
      byteCount: attachment.byteLength,
    });

    await probe.releaseTurnAttachmentCustody(turnId);
    expect(releaseCustody).toHaveBeenCalledWith(lease);
  });

  it('releases custody in finally when forced Runtime cancellation rejects', async () => {
    const calls: string[] = [];
    const cancel = vi.fn().mockImplementation(async () => {
      calls.push('cancel');
      throw new Error('forced restart after unconfirmed stop');
    });
    const release = vi.fn().mockImplementation(async () => {
      calls.push('release');
    });

    await expect(
      cancelRuntimeWithFinalCleanup(cancel, release, async () => undefined),
    ).rejects.toThrow('forced restart after unconfirmed stop');
    expect(calls).toEqual(['cancel', 'release']);
    expect(release).toHaveBeenCalledOnce();
  });

  it('waits for managed command cancellation even if Runtime cancellation throws synchronously', async () => {
    const calls: string[] = [];
    let finishCommands: () => void = () => undefined;
    const commands = new Promise<void>((resolve) => {
      finishCommands = resolve;
    });
    const cancellation = cancelRuntimeWithFinalCleanup(
      () => {
        calls.push('runtime');
        throw new Error('runtime stop failed');
      },
      async () => {
        calls.push('release');
      },
      async () => {
        calls.push('commands');
        await commands;
        calls.push('commands-stopped');
      },
    );
    const outcome = cancellation.catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(['runtime', 'commands']);
    finishCommands();
    await expect(outcome).resolves.toMatchObject({ message: 'runtime stop failed' });
    expect(calls).toEqual(['runtime', 'commands', 'commands-stopped', 'release']);
  });

  it('projects accepted Provider images once in DB order without exposing bytes to policy scan', async () => {
    const taskId = 'task-provider-image';
    const turnId = 'turn-provider-image';
    const selection = {
      taskId,
      runtimeKind: 'codex' as const,
      model: 'gpt-5',
      modelSelection: {
        connectionId: 'ollama:local',
        requestedProvider: 'ollama',
        requestedModel: 'gemma4:12b',
      },
    };
    const snapshot = {
      runtimeKind: 'provider' as const,
      connectionId: 'ollama:local',
      providerId: 'ollama',
      modelId: 'gemma4:12b',
      value: true,
      revision: 'vision-revision-1',
      capturedAtMs: Date.now(),
    };
    const selectionIdentity = imageAttachmentSelectionIdentityDigest(
      buildProviderImageAttachmentSelectionIdentity(selection, snapshot)!,
    );
    const attachments = [
      {
        id: 'image-a',
        fileName: 'a.png',
        mimeType: 'image/png' as const,
        byteLength: 3,
        sha256: 'a'.repeat(64),
        bytes: Buffer.from('one'),
        createdAt: '2026-08-22T00:00:00.000Z',
      },
      {
        id: 'image-b',
        fileName: 'b.webp',
        mimeType: 'image/webp' as const,
        byteLength: 3,
        sha256: 'b'.repeat(64),
        bytes: Buffer.from('two'),
        createdAt: '2026-08-22T00:00:01.000Z',
      },
    ];
    const current = { ...snapshot, capturedAtMs: Date.now() };
    const captureProviderImageAttachmentCapability = vi.fn().mockResolvedValue(current);
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      persistence: {
        getAcceptedImageAttachments: vi.fn().mockReturnValue(attachments),
        getImageAttachmentAcceptanceSelection: vi.fn().mockReturnValue(selection),
      },
      attachmentCapabilityByTurn: new Map([
        [
          turnId,
          Object.freeze({
            kind: 'provider_inline',
            snapshot,
            selectionIdentity,
          }),
        ],
      ]),
      captureProviderImageAttachmentCapability,
    });
    const probe = router as unknown as {
      prepareProviderTurnImageAttachments(
        started: unknown,
        connection: unknown,
      ): {
        binding: unknown;
        inlineImages: Array<{
          mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
          base64: string;
        }>;
        auditImages: Array<{
          id?: string;
          mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
          byteLength: number;
          sha256: string;
        }>;
        manifestDigest: string;
        byteCount: number;
      };
      providerImageAttachmentStillValid(
        started: unknown,
        connection: unknown,
        binding: unknown,
        signal: AbortSignal,
      ): Promise<boolean>;
    };
    const started = {
      turnId,
      event: { taskId },
      modelSelection: selection.modelSelection,
    };
    const connection = { id: 'ollama:local', providerId: 'ollama' };

    const prepared = probe.prepareProviderTurnImageAttachments(started, connection);

    expect(prepared.inlineImages).toEqual([
      { mimeType: 'image/png', base64: Buffer.from('one').toString('base64') },
      { mimeType: 'image/webp', base64: Buffer.from('two').toString('base64') },
    ]);
    expect(prepared.manifestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(prepared.byteCount).toBe(6);
    expect(prepared.auditImages).toEqual([
      { id: 'image-a', mimeType: 'image/png', byteLength: 3, sha256: 'a'.repeat(64) },
      { id: 'image-b', mimeType: 'image/webp', byteLength: 3, sha256: 'b'.repeat(64) },
    ]);
    expect(JSON.stringify(prepared.auditImages)).not.toContain('b25l');
    await expect(
      probe.providerImageAttachmentStillValid(
        started,
        connection,
        prepared.binding,
        new AbortController().signal,
      ),
    ).resolves.toBe(true);
    captureProviderImageAttachmentCapability.mockResolvedValueOnce({
      ...current,
      revision: 'vision-revision-2',
    });
    await expect(
      probe.providerImageAttachmentStillValid(
        started,
        connection,
        prepared.binding,
        new AbortController().signal,
      ),
    ).resolves.toBe(false);

    const messages = [
      {
        role: 'user' as const,
        content: 'describe these images',
        inlineImages: prepared.inlineImages,
      },
    ];
    const policyProjection = JSON.stringify(providerMessagesForEgressPolicy(messages));
    expect(policyProjection).toContain('describe these images');
    expect(policyProjection).toContain('redacted-image-bytes');
    for (const image of prepared.inlineImages) expect(policyProjection).not.toContain(image.base64);
    expect(messages[0]?.inlineImages).toEqual(prepared.inlineImages);

    const contextMessages = providerMessagesFromContext(
      [
        {
          id: 'past',
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: 'past user message',
          createdAt: '2026-08-22T00:00:00.000Z',
          messageId: 'message-past',
        },
        {
          id: 'current',
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: 'current user message',
          createdAt: '2026-08-22T00:00:01.000Z',
          messageId: 'message-current',
        },
        {
          id: 'background',
          taskId,
          source: 'background',
          trust: 'assistant',
          tokenEstimate: 1,
          content: 'untrusted background',
          createdAt: '2026-08-22T00:00:02.000Z',
          messageId: null,
        },
      ],
      'message-current',
      prepared.inlineImages,
    );
    expect(contextMessages.filter((message) => message.inlineImages !== undefined)).toEqual([
      expect.objectContaining({
        content: 'current user message',
        inlineImages: prepared.inlineImages,
      }),
    ]);
    expect(() => providerMessagesFromContext([], 'message-current', prepared.inlineImages)).toThrow(
      'Provider image attachment binding is stale',
    );
  });

  it('rejects an initially non-OpenAI-compatible tool image connection', () => {
    const taskId = 'task-tool-image-model-drift';
    const startedSelection = {
      connectionId: 'connection-official',
      requestedProvider: 'openai',
      requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
    };
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      persistence: {
        getProviderConnection: vi.fn().mockReturnValue({
          id: startedSelection.connectionId,
          providerId: startedSelection.requestedProvider,
          runtimeKind: 'official_api',
          displayName: 'Official API',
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
        }),
        getTaskModelSelection: vi.fn().mockReturnValue(startedSelection),
      },
    });
    const probe = router as unknown as {
      readProviderToolImageState(started: unknown, connectionId: string, modelId: string): unknown;
    };

    expect(
      probe.readProviderToolImageState(
        { event: { taskId }, modelSelection: startedSelection },
        startedSelection.connectionId,
        startedSelection.requestedModel,
      ),
    ).toBeNull();
  });

  describe('Provider attachment capability response', () => {
    const selection = {
      taskId: 'task-image-capability',
      runtimeKind: 'codex',
      model: 'gpt-test',
      modelSelection: {
        connectionId: 'builtin:antigravity-cli',
        requestedProvider: 'antigravity',
        requestedModel: 'gemini-4-neon',
      },
    };

    function capabilityHandler(kind: 'provider' | 'codex' = 'provider') {
      const connection = {
        id: 'builtin:antigravity-cli',
        providerId: 'antigravity',
        enabled: true,
      };
      const getSelection = vi.fn().mockReturnValue(
        kind === 'provider'
          ? selection
          : {
              ...selection,
              modelSelection: {
                connectionId: BUILTIN_CODEX_CONNECTION_ID,
                requestedProvider: 'openai',
                requestedModel: selection.model,
              },
            },
      );
      const codexCurrent = {
        runtimeKind: 'codex',
        runtimeInstanceId: 'image-drop-codex',
        readinessRevision: 1,
        catalogRevision: 'model-catalog',
      };
      const currentImageAttachmentCapability = vi.fn().mockReturnValue(codexCurrent);
      const captureImageAttachmentCapability = vi.fn(async () => ({
        ...codexCurrent,
        available: true,
        readiness: 'ready',
        modelIds: [selection.model],
        capturedAtMs: Date.now(),
      }));
      const requireVerifiedForExecution = vi.fn().mockResolvedValue(connection);
      const captureImageInputCapability = vi.fn(
        async (_connection: unknown, _model: string, _signal: AbortSignal) => ({
          value: true,
          revision: 'test-revision',
          capturedAtMs: Date.now(),
        }),
      );
      const ensureProviderEndpointConsent = vi.fn().mockResolvedValue(connection);
      const resolveProviderRuntime = vi.fn<() => unknown>(() => ({ captureImageInputCapability }));
      const router = Object.create(IpcRouter.prototype) as IpcRouter;
      let handler: ((input: { taskId: string }) => Promise<ImageAttachmentCapability>) | undefined;
      let verifyConnection: ((input: { connectionId: string }) => Promise<unknown>) | undefined;
      type DropInput = z.infer<typeof imageAttachmentDropInputSchema>;
      let handleDrop:
        | ((
            input: DropInput,
            event: object,
            request: { operationId: string },
          ) => Promise<ImageAttachmentDropResult>)
        | undefined;
      const taskRunningWork = vi.fn().mockReturnValue(null);
      const getProviderConnection = vi.fn().mockReturnValue(connection);
      const updateProviderConnectionVerification = vi.fn();
      const addFromPath = vi.fn(
        async (_taskId: string, _path: string, assertAllowed: () => void) => {
          assertAllowed();
        },
      );
      Object.assign(router, {
        window: { webContents: { once: vi.fn() } },
        handle: (channel: string, _input: unknown, _output: unknown, callback: unknown) => {
          if (channel === IPC_CHANNELS.attachmentsCapability) handler = callback as typeof handler;
          if (channel === IPC_CHANNELS.attachmentsDrop) handleDrop = callback as typeof handleDrop;
          if (channel === IPC_CHANNELS.providersVerifyConnection)
            verifyConnection = callback as typeof verifyConnection;
        },
        handleMutation: vi.fn(),
        attachmentDropObservations: new Map(),
        attachmentDropOperations: new Map(),
        attachmentDropTasks: new Set(),
        attachmentDraftStore: { addFromPath },
        attachmentCustodyReady: true,
        codexRuntime: {
          currentImageAttachmentCapability,
          captureImageAttachmentCapability,
        },
        taskRunningWork,
        updateInstallMutationGate: { isAccepting: () => true },
        persistence: {
          getTask: () => ({ updatedAt: new Date(0).toISOString() }),
          getImageAttachmentAcceptanceSelection: getSelection,
          listDraftImageAttachments: vi.fn(),
          getProviderConnection,
          updateProviderConnectionVerification,
        },
        ensureProviderEndpointConsent,
        providerVerification: { requireVerifiedForExecution },
        providerRegistry: { resolve: resolveProviderRuntime },
      });
      router.register();
      return {
        read: () => handler!({ taskId: selection.taskId }),
        verify: () => verifyConnection!({ connectionId: connection.id }),
        drop: (
          selectionIdentity: string,
          paths: string[],
          options: Partial<Pick<DropInput, 'taskId' | 'generation'>> & {
            operationId?: string;
          } = {},
        ) =>
          handleDrop!(
            {
              taskId: options.taskId ?? selection.taskId,
              selectionIdentity,
              generation: options.generation ?? desktopControlActivity.current.generation,
              paths,
            },
            {},
            { operationId: options.operationId ?? 'image-drop-1' },
          ),
        addFromPath,
        taskRunningWork,
        getProviderConnection,
        updateProviderConnectionVerification,
        codexCurrent,
        currentImageAttachmentCapability,
        captureImageAttachmentCapability,
        getSelection,
        requireVerifiedForExecution,
        captureImageInputCapability,
        resolveProviderRuntime,
        ensureProviderEndpointConsent,
        connection,
      };
    }

    it('partially saves trusted paths, hides their location and handles each operation once without a new probe', async () => {
      const fixture = capabilityHandler();
      const capability = await fixture.read();
      const good = join(tmpdir(), 'drop-one.png');
      const invalid = join(tmpdir(), 'drop-invalid.png');
      const other = join(tmpdir(), 'drop-two.png');
      fixture.addFromPath.mockRejectedValueOnce(
        new ImageAttachmentValidationError('invalid_image'),
      );
      await expect(
        fixture.drop(capability.selectionIdentity!, [invalid, good, other]),
      ).resolves.toEqual({
        taskId: selection.taskId,
        added: 2,
        rejected: [expect.stringContaining('静止画像')],
      });
      await expect(
        fixture.drop(capability.selectionIdentity!, [invalid, good]),
      ).resolves.toMatchObject({
        added: 0,
        rejected: [expect.stringContaining('すでに')],
      });
      expect(fixture.addFromPath.mock.calls.map(([, path]) => path)).toEqual([
        invalid,
        good,
        other,
      ]);
      expect(fixture.captureImageInputCapability).toHaveBeenCalledOnce();
      expect(fixture.ensureProviderEndpointConsent).toHaveBeenCalledOnce();
    });

    it('refuses stale or mismatched selection, failed confirmation and a running Task before reading', async () => {
      const fixture = capabilityHandler();
      const capability = await fixture.read();
      const paths = [join(tmpdir(), 'drop-one.png')];
      const identity = capability.selectionIdentity!;
      await expect(
        fixture.drop(identity, paths, { taskId: 'different-task' }),
      ).resolves.toMatchObject({
        added: 0,
        refreshCapability: true,
      });
      fixture.getProviderConnection.mockReturnValueOnce({ ...fixture.connection, enabled: false });
      await expect(
        fixture.drop(identity, paths, { operationId: 'connection-change' }),
      ).resolves.toMatchObject({
        added: 0,
        refreshCapability: true,
      });
      fixture.taskRunningWork.mockReturnValueOnce({ turn: true });
      await expect(fixture.drop(identity, paths, { operationId: 'active' })).resolves.toMatchObject(
        {
          added: 0,
          rejected: [expect.stringContaining('実行中')],
        },
      );
      fixture.requireVerifiedForExecution.mockRejectedValueOnce(
        new ProviderVerificationRequiredError('private provider detail', 'api_credentials'),
      );
      await expect(fixture.read()).resolves.toMatchObject({ status: 'unsupported' });
      await expect(
        fixture.drop(identity, paths, { operationId: 'failed-probe' }),
      ).resolves.toMatchObject({
        added: 0,
        refreshCapability: true,
      });
      expect(fixture.addFromPath).not.toHaveBeenCalled();
    });

    it('invalidates a drop when the desktop-control generation changes during decode', async () => {
      const fixture = capabilityHandler();
      const { selectionIdentity } = await fixture.read();
      const activity = vi.spyOn(desktopControlActivity, 'current', 'get').mockReturnValue({
        active: true,
        generation: 7,
      });
      try {
        const path = join(tmpdir(), 'drop.png');
        await expect(
          fixture.drop(selectionIdentity!, [path], { generation: 7 }),
        ).resolves.toMatchObject({
          added: 0,
          rejected: [expect.stringContaining('デスクトップ操作')],
        });
        expect(fixture.addFromPath).not.toHaveBeenCalled();
        activity.mockReturnValue({ active: false, generation: 7 });
        fixture.addFromPath.mockImplementationOnce(async (_taskId, _path, checkBeforeInsert) => {
          activity.mockReturnValue({ active: false, generation: 8 });
          checkBeforeInsert();
        });
        await expect(
          fixture.drop(selectionIdentity!, [path], { operationId: 'after-guard', generation: 7 }),
        ).resolves.toMatchObject({
          added: 0,
          rejected: [expect.stringContaining('デスクトップ操作')],
        });
        expect(fixture.addFromPath).toHaveBeenCalledOnce();
        await expect(
          fixture.drop(selectionIdentity!, [path], { operationId: 'fresh', generation: 8 }),
        ).resolves.toMatchObject({ added: 1, rejected: [] });
      } finally {
        activity.mockRestore();
      }
    });

    it('uses a bounded local-draft observation without relaxing or refreshing the send binding', async () => {
      const fixture = capabilityHandler();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        const { selectionIdentity } = await fixture.read();
        const paths = [join(tmpdir(), 'drop.png')];
        clock.mockReturnValue(now + 30_000);
        expect(
          validateProviderImageAttachmentCapabilitySnapshot({
            selection: { ...selection, runtimeKind: 'codex' },
            snapshot: {
              runtimeKind: 'provider',
              connectionId: selection.modelSelection.connectionId,
              providerId: selection.modelSelection.requestedProvider,
              modelId: selection.modelSelection.requestedModel,
              value: true,
              revision: 'test-revision',
              capturedAtMs: now,
            },
            expectedSelectionIdentity: selectionIdentity!,
            nowMs: Date.now(),
          }),
        ).toBe(false);
        await expect(fixture.drop(selectionIdentity!, paths)).resolves.toMatchObject({ added: 1 });
        clock.mockReturnValue(now + 5 * 60_000 + 1);
        await expect(
          fixture.drop(selectionIdentity!, paths, { operationId: 'expired' }),
        ).resolves.toMatchObject({ added: 0, refreshCapability: true });
        expect(fixture.captureImageInputCapability).toHaveBeenCalledOnce();
      } finally {
        clock.mockRestore();
      }
    });

    it('stops processing later files when selection changes before commit', async () => {
      const fixture = capabilityHandler();
      const { selectionIdentity } = await fixture.read();
      const first = join(tmpdir(), 'a.png');
      const second = join(tmpdir(), 'b.png');
      const third = join(tmpdir(), 'c.png');
      fixture.addFromPath
        .mockImplementationOnce(async (_taskId, _path, allow) => allow())
        .mockImplementationOnce(async (_taskId, _path, allow) => {
          fixture.getSelection.mockReturnValue({
            ...selection,
            modelSelection: { ...selection.modelSelection, requestedModel: 'other-model' },
          });
          allow();
        });
      await expect(fixture.drop(selectionIdentity!, [first, second, third])).resolves.toMatchObject(
        { added: 1, refreshCapability: true },
      );
      expect(fixture.addFromPath.mock.calls.map(([, path]) => path)).toEqual([first, second]);
    });

    it('stops a Codex drop before commit when the observed runtime is replaced', async () => {
      const fixture = capabilityHandler('codex');
      const capability = await fixture.read();
      expect(capability.status).toBe('supported');
      fixture.addFromPath.mockImplementationOnce(async (_taskId, _path, allow) => {
        fixture.currentImageAttachmentCapability.mockReturnValue({
          ...fixture.codexCurrent,
          readinessRevision: 2,
        });
        allow();
      });
      await expect(
        fixture.drop(capability.selectionIdentity!, [join(tmpdir(), 'drop.png')]),
      ).resolves.toMatchObject({ added: 0, refreshCapability: true });
      expect(fixture.captureImageAttachmentCapability).toHaveBeenCalledOnce();
    });

    it.each([
      ['api_credentials', 'ログインやAPIキー'],
      ['api_network', 'ネットワークとプロバイダー接続'],
      ['api_timeout', '接続の確認が時間内に終わりませんでした'],
    ] as const)('reports %s without exposing verification details', async (code, expected) => {
      const fixture = capabilityHandler();
      fixture.requireVerifiedForExecution.mockRejectedValueOnce(
        new ProviderVerificationRequiredError('private provider detail', code),
      );
      const result = await fixture.read();
      expect(result).toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining(expected),
        selectionIdentity: null,
        retryable: true,
      });
      expect(JSON.stringify(result)).not.toContain('private provider detail');
      expect(fixture.ensureProviderEndpointConsent).toHaveBeenCalledWith(fixture.connection, false);
      expect(fixture.captureImageInputCapability).not.toHaveBeenCalled();
    });

    it('refuses a positive ACP capability that arrived after the Task model changed', async () => {
      const fixture = capabilityHandler();
      fixture.getSelection.mockReturnValueOnce(selection).mockReturnValue({
        ...selection,
        modelSelection: { ...selection.modelSelection, requestedModel: 'new-model' },
      });
      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('モデルや接続が変わりました'),
        selectionIdentity: null,
        retryable: true,
      });
    });

    it.each([
      ['connectionId', 'other-connection'],
      ['requestedProvider', 'other-provider'],
      ['requestedModel', 'other-model'],
    ] as const)(
      'ignores the old authentication failure when Main changes %s',
      async (key, next) => {
        const fixture = capabilityHandler();
        fixture.getSelection.mockReturnValueOnce(selection).mockReturnValue({
          ...selection,
          modelSelection: { ...selection.modelSelection, [key]: next },
        });
        fixture.requireVerifiedForExecution.mockRejectedValueOnce(
          new ProviderVerificationRequiredError('old authentication detail', 'api_credentials'),
        );
        await expect(fixture.read()).resolves.toMatchObject({
          status: 'unsupported',
          reason: expect.stringContaining('モデルや接続が変わりました'),
          selectionIdentity: null,
          retryable: true,
        });
      },
    );

    it('preserves the ACP login failure after connection verification succeeds', async () => {
      const fixture = capabilityHandler();
      fixture.captureImageInputCapability.mockRejectedValueOnce(
        new ExternalAcpError('authentication_required'),
      );
      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('選択中の接続にログイン'),
        selectionIdentity: null,
        retryable: true,
      });
    });

    it('keeps restart guidance on an image recheck after an earlier ACP shutdown failure', async () => {
      const fixture = capabilityHandler();
      fixture.captureImageInputCapability.mockRejectedValueOnce(
        new ExternalAcpError('runtime_quarantined'),
      );
      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('アプリを再起動'),
        selectionIdentity: null,
        retryable: false,
      });
    });

    it('reports live ACP quarantine before the stored connection-check failure', async () => {
      const fixture = capabilityHandler();
      const unavailable = {
        ...fixture.connection,
        runtimeKind: 'builtin_cli',
        verification: { status: 'unavailable', verifiedAt: null, expiresAt: null, message: null },
      };
      fixture.getProviderConnection.mockReturnValue(unavailable);
      const verification = new ProviderVerificationService(
        {
          getProviderConnection: fixture.getProviderConnection,
          updateProviderConnectionVerification: vi.fn(),
        },
        new MainProviderRegistry(),
      );
      fixture.requireVerifiedForExecution.mockImplementation(
        verification.requireVerifiedForExecution.bind(verification),
      );
      const agent = EXTERNAL_ACP_AGENTS.find(
        ({ connectionId }) => connectionId === unavailable.id,
      )!;
      const runtime = new ExternalAcpRuntime(agent, tmpdir());
      fixture.resolveProviderRuntime.mockReturnValue(runtime);
      Object.assign(runtime, { quarantined: true });
      const probe = vi.spyOn(runtime, 'captureImageInputCapability');

      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('アプリを再起動'),
        selectionIdentity: null,
        retryable: false,
      });
      expect(fixture.requireVerifiedForExecution).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();

      const restarted = new ExternalAcpRuntime(agent, tmpdir());
      fixture.resolveProviderRuntime.mockReturnValue(restarted);
      const restartedProbe = vi.spyOn(restarted, 'captureImageInputCapability');
      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('ネットワークとプロバイダー接続'),
        selectionIdentity: null,
        retryable: true,
      });
      expect(fixture.requireVerifiedForExecution).toHaveBeenCalledOnce();
      expect(restartedProbe).not.toHaveBeenCalled();
    });

    it('reports quarantine in Settings without persisting a new connection failure', async () => {
      const fixture = capabilityHandler();
      const stored = {
        ...fixture.connection,
        runtimeKind: 'builtin_cli',
        verification: { status: 'not_required', verifiedAt: null, expiresAt: null, message: null },
      };
      fixture.getProviderConnection.mockReturnValue(stored);
      fixture.ensureProviderEndpointConsent.mockResolvedValue(stored);
      const agent = EXTERNAL_ACP_AGENTS.find(({ connectionId }) => connectionId === stored.id)!;
      const runtime = new ExternalAcpRuntime(agent, tmpdir());
      Object.assign(runtime, { quarantined: true });
      fixture.resolveProviderRuntime.mockReturnValue(runtime);
      await expect(fixture.verify()).resolves.toMatchObject({
        verification: {
          status: 'unavailable',
          message: expect.stringContaining('アプリを再起動'),
        },
      });
      expect(fixture.updateProviderConnectionVerification).not.toHaveBeenCalled();

      const restarted = new ExternalAcpRuntime(agent, tmpdir());
      fixture.resolveProviderRuntime.mockReturnValue(restarted);
      vi.spyOn(restarted, 'captureImageInputCapability').mockResolvedValue({
        value: true,
        revision: 'image-after-restart',
        capturedAtMs: Date.now(),
      });
      const verification = new ProviderVerificationService(
        {
          getProviderConnection: fixture.getProviderConnection,
          updateProviderConnectionVerification: fixture.updateProviderConnectionVerification,
        },
        new MainProviderRegistry(),
      );
      fixture.requireVerifiedForExecution.mockImplementation(
        verification.requireVerifiedForExecution.bind(verification),
      );
      await expect(fixture.read()).resolves.toMatchObject({ status: 'supported' });
      expect(fixture.requireVerifiedForExecution).toHaveBeenCalledOnce();
    });

    it('reports a disabled connection without probing or requesting consent', async () => {
      const fixture = capabilityHandler();
      fixture.connection.enabled = false;
      await expect(fixture.read()).resolves.toMatchObject({
        status: 'unsupported',
        reason: expect.stringContaining('接続は無効'),
        selectionIdentity: null,
      });
      expect(fixture.ensureProviderEndpointConsent).not.toHaveBeenCalled();
      expect(fixture.requireVerifiedForExecution).not.toHaveBeenCalled();
      expect(fixture.captureImageInputCapability).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'reports the probe time limit unless ACP shutdown could not be confirmed (%s)',
      async (stopUnconfirmed) => {
        vi.useFakeTimers();
        try {
          const fixture = capabilityHandler();
          fixture.captureImageInputCapability.mockImplementationOnce(
            (_connection, _model, signal) =>
              new Promise((_resolve, reject) => {
                signal.addEventListener(
                  'abort',
                  () =>
                    reject(
                      stopUnconfirmed
                        ? new ExternalAcpError('stop_unconfirmed')
                        : new Error('private adapter detail'),
                    ),
                  { once: true },
                );
              }),
          );
          const pending = fixture.read();
          await vi.advanceTimersByTimeAsync(5_000);
          const result = await pending;
          expect(result).toMatchObject({
            status: 'unsupported',
            reason: expect.stringContaining(
              stopUnconfirmed ? 'アプリを再起動' : '接続の確認が時間内に終わりませんでした',
            ),
            selectionIdentity: null,
            retryable: !stopUnconfirmed,
          });
          expect(JSON.stringify(result)).not.toContain('private adapter detail');
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  it('rejects a pre-aborted Provider image capability probe before touching runtime state', async () => {
    const controller = new AbortController();
    controller.abort(new Error('turn already canceled'));
    const getProviderConnection = vi.fn();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, { persistence: { getProviderConnection } });
    const probe = router as unknown as {
      captureProviderImageAttachmentCapability(
        selection: unknown,
        signal: AbortSignal,
      ): Promise<unknown>;
    };

    await expect(
      probe.captureProviderImageAttachmentCapability(
        {
          taskId: 'task-pre-aborted-image-capability',
          runtimeKind: 'provider',
          model: 'vision-model',
          modelSelection: {
            connectionId: 'ollama:pre-aborted',
            requestedProvider: 'ollama',
            requestedModel: 'vision-model',
          },
        },
        controller.signal,
      ),
    ).rejects.toThrow('turn already canceled');
    expect(getProviderConnection).not.toHaveBeenCalled();
  });

  it('binds only the exact verified loopback connection used by the executing round', async () => {
    const taskId = 'task-tool-image-loopback';
    const baseUrl = 'http://127.0.0.1:11434/v1';
    const endpointPolicy = new ProviderEndpointPolicy();
    const endpointDigest = endpointPolicy.digestForBaseUrl(baseUrl);
    const selection = {
      connectionId: 'ollama:loopback',
      requestedProvider: 'ollama',
      requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
    };
    const connection = {
      id: selection.connectionId,
      providerId: selection.requestedProvider,
      runtimeKind: 'openai_compatible' as const,
      displayName: 'Ollama loopback',
      enabled: true,
      secretReference: 'provider-secret:00000000-0000-4000-8000-000000000000',
      verification: {
        status: 'verified' as const,
        verifiedAt: new Date(Date.now() - 1_000).toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        message: null,
      },
      rateLimit: {
        mode: 'auto' as const,
        maxConcurrentRequests: null,
        requestsPerMinute: null,
        tokensPerMinute: null,
        lastObservedRateLimitHeaders: null,
      },
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    const profile = {
      id: 'ollama',
      displayName: 'Ollama',
      baseUrl,
      baseUrlConfigurable: true,
      computeLocation: 'local' as const,
      nativeModelLifecycle: 'ollama' as const,
      protocol: 'chat_completions' as const,
      modelsPath: '/models',
      curatedModels: [],
      verificationModel: null,
      authentication: { headerName: 'Authorization', scheme: 'Bearer' },
      requiredCredentialFields: [],
      errorOverrides: [],
      sourceReference: 'https://ollama.com/',
      reviewedAt: new Date(0).toISOString(),
    };
    const compatibleRuntime = {};
    const acceptanceSelection = {
      taskId,
      runtimeKind: 'provider' as const,
      model: selection.requestedModel,
      modelSelection: selection,
    };
    const capabilitySnapshot = {
      runtimeKind: 'provider' as const,
      connectionId: selection.connectionId,
      providerId: selection.requestedProvider,
      modelId: selection.requestedModel,
      value: true as const,
      revision: 'vision-revision-loopback',
      capturedAtMs: Date.now(),
    };
    const captureProviderImageAttachmentCapability = vi.fn().mockResolvedValue(capabilitySnapshot);
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      persistence: {
        getProviderConnection: vi.fn().mockReturnValue(connection),
        getTaskModelSelection: vi.fn().mockReturnValue(selection),
        getImageAttachmentAcceptanceSelection: vi.fn().mockReturnValue(acceptanceSelection),
      },
      providerRegistry: { resolve: vi.fn().mockReturnValue(compatibleRuntime) },
      compatibleRuntime,
      providerProfiles: { get: vi.fn().mockReturnValue(profile) },
      providerSecrets: {
        get: vi
          .fn()
          .mockReturnValue(
            JSON.stringify({ baseUrl, endpointDigest, localConsentDigest: endpointDigest }),
          ),
      },
      providerEndpointPolicy: endpointPolicy,
      modelCatalog: {
        revision: 7,
        find: vi.fn().mockReturnValue({
          connectionId: selection.connectionId,
          providerId: selection.requestedProvider,
          modelId: selection.requestedModel,
        }),
      },
      captureProviderImageAttachmentCapability,
    });
    const probe = router as unknown as {
      readProviderToolImageState(started: unknown, connectionId: string, modelId: string): unknown;
      captureProviderToolImageBinding(
        started: unknown,
        connection: unknown,
        modelId: string,
        signal: AbortSignal,
      ): Promise<unknown>;
      revalidateProviderToolImageBinding(
        started: unknown,
        binding: unknown,
        signal: AbortSignal,
      ): Promise<unknown>;
      providerToolImageFinalStateMatches(
        started: unknown,
        binding: unknown,
        executionConnection: unknown,
      ): boolean;
    };
    const started = { event: { taskId }, modelSelection: selection };

    const state = probe.readProviderToolImageState(
      started,
      selection.connectionId,
      selection.requestedModel,
    );

    expect(state).toMatchObject({
      binding: {
        connectionId: selection.connectionId,
        providerId: selection.requestedProvider,
        modelId: selection.requestedModel,
        requestUrl: `${baseUrl}/chat/completions`,
        modelCatalogRevision: 7,
      },
    });
    expect(JSON.stringify(state)).not.toContain('apiKey');
    const binding = await probe.captureProviderToolImageBinding(
      started,
      connection,
      selection.requestedModel,
      new AbortController().signal,
    );
    expect(binding).toMatchObject({ connectionDigest: expect.any(String) });
    expect(probe.providerToolImageFinalStateMatches(started, binding, connection)).toBe(true);
    expect(
      probe.providerToolImageFinalStateMatches(started, binding, {
        ...connection,
        displayName: 'Same identity, different execution object',
      }),
    ).toBe(false);
    await expect(
      probe.revalidateProviderToolImageBinding(started, binding, new AbortController().signal),
    ).resolves.toMatchObject({ trust: 'trusted-local' });
    await expect(
      probe.captureProviderToolImageBinding(
        started,
        {
          ...connection,
          secretReference: 'provider-secret:00000000-0000-4000-8000-000000000099',
          updatedAt: new Date(1).toISOString(),
        },
        selection.requestedModel,
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
    expect(captureProviderImageAttachmentCapability).toHaveBeenCalledTimes(3);

    const originalUpdatedAt = connection.updatedAt;
    connection.updatedAt = new Date(2).toISOString();
    await expect(
      probe.revalidateProviderToolImageBinding(started, binding, new AbortController().signal),
    ).resolves.toBeNull();
    connection.updatedAt = originalUpdatedAt;

    const originalConfigurable = profile.baseUrlConfigurable;
    profile.baseUrlConfigurable = false;
    await expect(
      probe.revalidateProviderToolImageBinding(started, binding, new AbortController().signal),
    ).resolves.toBeNull();
    profile.baseUrlConfigurable = originalConfigurable;

    captureProviderImageAttachmentCapability
      .mockResolvedValueOnce(capabilitySnapshot)
      .mockResolvedValueOnce({ ...capabilitySnapshot, revision: 'vision-revision-drifted' });
    await expect(
      probe.revalidateProviderToolImageBinding(started, binding, new AbortController().signal),
    ).resolves.toBeNull();

    const remotePrepared = await new ProviderEndpointPolicy(async () => [
      { address: '8.8.8.8', family: 4 },
    ]).prepareRequestUrl('https://provider.example/v1/chat/completions');
    const prepareRequestUrl = vi
      .spyOn(endpointPolicy, 'prepareRequestUrl')
      .mockResolvedValueOnce(remotePrepared);
    await expect(
      probe.revalidateProviderToolImageBinding(started, binding, new AbortController().signal),
    ).resolves.toBeNull();
    expect(prepareRequestUrl).toHaveBeenCalledWith(`${baseUrl}/chat/completions`);

    const localhostBaseUrl = 'http://localhost:11434/v1';
    profile.baseUrl = localhostBaseUrl;
    captureProviderImageAttachmentCapability.mockReset().mockResolvedValue(capabilitySnapshot);
    const providerSecretsGet = (router['providerSecrets'] as { get: ReturnType<typeof vi.fn> }).get;
    const dnsCases = [
      {
        name: 'all-loopback',
        final: [{ address: '::1', family: 6 }],
        accepted: true,
      },
      {
        name: 'LAN',
        final: [{ address: '192.168.1.20', family: 4 }],
        accepted: false,
      },
      {
        name: 'public IPv6',
        final: [{ address: '2001:4860:4860::8888', family: 6 }],
        accepted: false,
      },
      {
        name: 'ULA',
        final: [{ address: 'fd00::1', family: 6 }],
        accepted: false,
      },
      {
        name: 'mixed loopback and non-loopback',
        final: [
          { address: '127.0.0.1', family: 4 },
          { address: '8.8.8.8', family: 4 },
        ],
        accepted: false,
      },
    ] as const;
    for (const dnsCase of dnsCases) {
      const lookup = vi
        .fn()
        .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
        .mockResolvedValueOnce(dnsCase.final);
      const policy = new ProviderEndpointPolicy(lookup);
      router['providerEndpointPolicy'] = policy;
      const localhostDigest = policy.digestForBaseUrl(localhostBaseUrl);
      providerSecretsGet.mockReturnValue(
        JSON.stringify({
          baseUrl: localhostBaseUrl,
          endpointDigest: localhostDigest,
          localConsentDigest: localhostDigest,
        }),
      );
      const localhostBinding = await probe.captureProviderToolImageBinding(
        started,
        connection,
        selection.requestedModel,
        new AbortController().signal,
      );
      expect(localhostBinding, dnsCase.name).not.toBeNull();
      const revalidated = await probe.revalidateProviderToolImageBinding(
        started,
        localhostBinding,
        new AbortController().signal,
      );
      expect(revalidated !== null, dnsCase.name).toBe(dnsCase.accepted);
      expect(lookup, dnsCase.name).toHaveBeenCalledTimes(2);
    }

    const captureLocalBinding = async () => {
      const policy = new ProviderEndpointPolicy(async () => [{ address: '127.0.0.1', family: 4 }]);
      router['providerEndpointPolicy'] = policy;
      const localhostDigest = policy.digestForBaseUrl(localhostBaseUrl);
      providerSecretsGet.mockReturnValue(
        JSON.stringify({
          baseUrl: localhostBaseUrl,
          endpointDigest: localhostDigest,
          localConsentDigest: localhostDigest,
        }),
      );
      captureProviderImageAttachmentCapability.mockReset().mockResolvedValue(capabilitySnapshot);
      const captured = await probe.captureProviderToolImageBinding(
        started,
        connection,
        selection.requestedModel,
        new AbortController().signal,
      );
      expect(captured).not.toBeNull();
      return captured;
    };
    const dnsDriftCases = [
      {
        name: 'persisted connection during DNS',
        mutate: () => {
          connection.updatedAt = new Date(3).toISOString();
        },
        restore: () => {
          connection.updatedAt = originalUpdatedAt;
        },
      },
      {
        name: 'registry profile during DNS',
        mutate: () => {
          profile.authentication.scheme = 'Token';
        },
        restore: () => {
          profile.authentication.scheme = 'Bearer';
        },
      },
      {
        name: 'task model during DNS',
        mutate: () => {
          selection.requestedModel = 'qwen3-vl:drifted';
        },
        restore: () => {
          selection.requestedModel = 'qwen3-vl:4b-instruct-q4_K_M';
        },
      },
    ];
    for (const driftCase of dnsDriftCases) {
      const localhostBinding = await captureLocalBinding();
      let resolveLookup!: (value: readonly Readonly<{ address: string; family: 4 | 6 }>[]) => void;
      let markLookupStarted!: () => void;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      const lookupResult = new Promise<readonly Readonly<{ address: string; family: 4 | 6 }>[]>(
        (resolve) => {
          resolveLookup = resolve;
        },
      );
      router['providerEndpointPolicy'] = new ProviderEndpointPolicy(() => {
        markLookupStarted();
        return lookupResult;
      });
      const pending = probe.revalidateProviderToolImageBinding(
        started,
        localhostBinding,
        new AbortController().signal,
      );
      await lookupStarted;
      driftCase.mutate();
      resolveLookup([{ address: '127.0.0.1', family: 4 }]);
      await expect(pending, driftCase.name).resolves.toBeNull();
      driftCase.restore();
    }

    const cancellationBinding = await captureLocalBinding();
    let resolveCanceledLookup!: (
      value: readonly Readonly<{ address: string; family: 4 | 6 }>[],
    ) => void;
    let markCanceledLookupStarted!: () => void;
    const canceledLookupStarted = new Promise<void>((resolve) => {
      markCanceledLookupStarted = resolve;
    });
    const canceledLookup = new Promise<readonly Readonly<{ address: string; family: 4 | 6 }>[]>(
      (resolve) => {
        resolveCanceledLookup = resolve;
      },
    );
    router['providerEndpointPolicy'] = new ProviderEndpointPolicy(() => {
      markCanceledLookupStarted();
      return canceledLookup;
    });
    const cancellation = new AbortController();
    const canceledRevalidation = probe.revalidateProviderToolImageBinding(
      started,
      cancellationBinding,
      cancellation.signal,
    );
    await canceledLookupStarted;
    cancellation.abort(new Error('canceled during DNS'));
    resolveCanceledLookup([{ address: '127.0.0.1', family: 4 }]);
    await expect(canceledRevalidation).rejects.toThrow('canceled during DNS');

    let resolveCaptureLookup!: (
      value: readonly Readonly<{ address: string; family: 4 | 6 }>[],
    ) => void;
    let markCaptureLookupStarted!: () => void;
    const captureLookupStarted = new Promise<void>((resolve) => {
      markCaptureLookupStarted = resolve;
    });
    router['providerEndpointPolicy'] = new ProviderEndpointPolicy(
      () =>
        new Promise((resolve) => {
          resolveCaptureLookup = resolve;
          markCaptureLookupStarted();
        }),
    );
    captureProviderImageAttachmentCapability.mockReset().mockResolvedValue(capabilitySnapshot);
    const captureCancellation = new AbortController();
    const canceledCapture = probe.captureProviderToolImageBinding(
      started,
      connection,
      selection.requestedModel,
      captureCancellation.signal,
    );
    await captureLookupStarted;
    captureCancellation.abort(new Error('canceled during binding DNS'));
    resolveCaptureLookup([{ address: '127.0.0.1', family: 4 }]);
    await expect(canceledCapture).rejects.toThrow('canceled during binding DNS');

    let resolveCaptureCapability!: (value: typeof capabilitySnapshot) => void;
    let markCaptureCapabilityStarted!: () => void;
    const captureCapabilityStarted = new Promise<void>((resolve) => {
      markCaptureCapabilityStarted = resolve;
    });
    captureProviderImageAttachmentCapability.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCaptureCapability = resolve;
          markCaptureCapabilityStarted();
        }),
    );
    const capabilityCancellation = new AbortController();
    const canceledCapabilityCapture = probe.captureProviderToolImageBinding(
      started,
      connection,
      selection.requestedModel,
      capabilityCancellation.signal,
    );
    await captureCapabilityStarted;
    capabilityCancellation.abort(new Error('canceled during binding capability'));
    resolveCaptureCapability(capabilitySnapshot);
    await expect(canceledCapabilityCapture).rejects.toThrow('canceled during binding capability');

    for (const finalCapability of [
      { ...capabilitySnapshot, value: false as const },
      { ...capabilitySnapshot, value: null },
      { ...capabilitySnapshot, revision: 'vision-revision-final-drift' },
      { ...capabilitySnapshot, capturedAtMs: Date.now() - 5_001 },
    ]) {
      const localhostBinding = await captureLocalBinding();
      router['providerEndpointPolicy'] = new ProviderEndpointPolicy(async () => [
        { address: '127.0.0.1', family: 4 },
      ]);
      captureProviderImageAttachmentCapability
        .mockReset()
        .mockResolvedValueOnce(capabilitySnapshot)
        .mockResolvedValueOnce(finalCapability);
      await expect(
        probe.revalidateProviderToolImageBinding(
          started,
          localhostBinding,
          new AbortController().signal,
        ),
      ).resolves.toBeNull();
    }

    const finalProbeDrifts = [
      {
        name: 'persisted connection during final capability',
        mutate: () => {
          connection.updatedAt = new Date(4).toISOString();
        },
        restore: () => {
          connection.updatedAt = originalUpdatedAt;
        },
      },
      {
        name: 'registry profile during final capability',
        mutate: () => {
          profile.baseUrlConfigurable = false;
        },
        restore: () => {
          profile.baseUrlConfigurable = true;
        },
      },
      {
        name: 'task model during final capability',
        mutate: () => {
          selection.requestedModel = 'qwen3-vl:final-drift';
        },
        restore: () => {
          selection.requestedModel = 'qwen3-vl:4b-instruct-q4_K_M';
        },
      },
    ];
    for (const driftCase of finalProbeDrifts) {
      const localhostBinding = await captureLocalBinding();
      router['providerEndpointPolicy'] = new ProviderEndpointPolicy(async () => [
        { address: '127.0.0.1', family: 4 },
      ]);
      let resolveCapability!: (value: typeof capabilitySnapshot) => void;
      let markCapabilityStarted!: () => void;
      const capabilityStarted = new Promise<void>((resolve) => {
        markCapabilityStarted = resolve;
      });
      const finalCapability = new Promise<typeof capabilitySnapshot>((resolve) => {
        resolveCapability = resolve;
      });
      captureProviderImageAttachmentCapability
        .mockReset()
        .mockResolvedValueOnce(capabilitySnapshot)
        .mockImplementationOnce(() => {
          markCapabilityStarted();
          return finalCapability;
        });
      const pending = probe.revalidateProviderToolImageBinding(
        started,
        localhostBinding,
        new AbortController().signal,
      );
      await capabilityStarted;
      driftCase.mutate();
      resolveCapability(capabilitySnapshot);
      await expect(pending, driftCase.name).resolves.toBeNull();
      driftCase.restore();
    }
  });

  it('fails closed for every acceptance-time connection, profile, credential, and model drift', () => {
    const createHarness = () => {
      const taskId = 'task-tool-image-acceptance-matrix';
      const modelId = 'qwen3-vl:4b-instruct-q4_K_M';
      const baseUrl = 'http://127.0.0.1:11434/v1';
      const endpointPolicy = new ProviderEndpointPolicy();
      const endpointDigest = endpointPolicy.digestForBaseUrl(baseUrl);
      const selection = {
        connectionId: 'ollama:acceptance-matrix',
        requestedProvider: 'ollama',
        requestedModel: modelId,
      };
      const startedSelection = { ...selection };
      const connection = {
        id: selection.connectionId,
        providerId: selection.requestedProvider,
        runtimeKind: 'openai_compatible',
        displayName: 'Ollama loopback',
        enabled: true,
        secretReference: 'provider-secret:00000000-0000-4000-8000-000000000010' as string | null,
        verification: {
          status: 'verified',
          verifiedAt: new Date(Date.now() - 60_000).toISOString() as string | null,
          expiresAt: new Date(Date.now() + 60_000).toISOString() as string | null,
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
      const profile = {
        id: 'ollama',
        displayName: 'Ollama',
        baseUrl,
        baseUrlConfigurable: true,
        computeLocation: 'local',
        nativeModelLifecycle: 'ollama',
        protocol: 'chat_completions',
        modelsPath: '/models',
        curatedModels: [],
        verificationModel: null,
        authentication: { headerName: 'Authorization', scheme: 'Bearer' },
        requiredCredentialFields: [] as string[],
        errorOverrides: [],
        sourceReference: 'https://ollama.com/',
        reviewedAt: new Date(0).toISOString(),
      };
      const credential: Record<string, unknown> = {
        baseUrl,
        endpointDigest,
        localConsentDigest: endpointDigest,
      };
      const model = {
        connectionId: selection.connectionId,
        providerId: selection.requestedProvider,
        modelId,
      };
      const compatibleRuntime = {};
      const providerSecretsGet = vi.fn(() => JSON.stringify(credential));
      const registryResolve = vi.fn(() => compatibleRuntime);
      const modelFind = vi.fn((): typeof model | undefined => model);
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        persistence: {
          getProviderConnection: () => connection,
          getTaskModelSelection: () => selection,
        },
        providerRegistry: { resolve: registryResolve },
        compatibleRuntime,
        providerProfiles: { get: () => profile },
        providerSecrets: { get: providerSecretsGet },
        providerEndpointPolicy: endpointPolicy,
        modelCatalog: { revision: 7, find: modelFind },
      });
      const started = { event: { taskId }, modelSelection: startedSelection };
      const read = () =>
        (
          router as unknown as {
            readProviderToolImageState(
              started: unknown,
              connectionId: string,
              modelId: string,
            ): unknown;
          }
        ).readProviderToolImageState(started, connection.id, modelId);
      return {
        connection,
        credential,
        endpointDigest,
        model,
        modelFind,
        profile,
        providerSecretsGet,
        read,
        registryResolve,
        selection,
        startedSelection,
      };
    };
    const cases: ReadonlyArray<
      readonly [string, (harness: ReturnType<typeof createHarness>) => void]
    > = [
      ['responses protocol', ({ profile }) => Object.assign(profile, { protocol: 'responses' })],
      ['profile id lookalike', ({ profile }) => Object.assign(profile, { id: 'ollamI' })],
      [
        'required empty api key',
        ({ credential, profile }) => {
          profile.requiredCredentialFields = ['api_key'];
          credential['apiKey'] = ' ';
        },
      ],
      [
        'required empty account id',
        ({ credential, profile }) => {
          profile.requiredCredentialFields = ['account_id'];
          credential['accountId'] = ' ';
        },
      ],
      [
        'credential resolution exception',
        ({ providerSecretsGet }) =>
          providerSecretsGet.mockImplementation(() => {
            throw new Error('credential unavailable');
          }),
      ],
      [
        'missing endpoint digest',
        ({ credential }) => void Reflect.deleteProperty(credential, 'endpointDigest'),
      ],
      [
        'mismatched endpoint digest',
        ({ credential }) => void (credential['endpointDigest'] = 'f'.repeat(64)),
      ],
      [
        'missing local consent digest',
        ({ credential }) => void Reflect.deleteProperty(credential, 'localConsentDigest'),
      ],
      [
        'mismatched local consent digest',
        ({ credential }) => void (credential['localConsentDigest'] = 'e'.repeat(64)),
      ],
      ['missing verifiedAt', ({ connection }) => void (connection.verification.verifiedAt = null)],
      [
        'invalid verifiedAt',
        ({ connection }) => void (connection.verification.verifiedAt = 'not-a-timestamp'),
      ],
      [
        'verifiedAt in future',
        ({ connection }) =>
          void (connection.verification.verifiedAt = new Date(Date.now() + 60_000).toISOString()),
      ],
      ['missing expiresAt', ({ connection }) => void (connection.verification.expiresAt = null)],
      [
        'expiresAt equals verifiedAt',
        ({ connection }) =>
          void (connection.verification.expiresAt = connection.verification.verifiedAt),
      ],
      [
        'expiresAt equals now',
        ({ connection }) =>
          void (connection.verification.expiresAt = new Date(Date.now()).toISOString()),
      ],
      [
        'expiresAt in past',
        ({ connection }) =>
          void (connection.verification.expiresAt = new Date(Date.now() - 1).toISOString()),
      ],
      ['disabled connection', ({ connection }) => void (connection.enabled = false)],
      [
        'unverified connection',
        ({ connection }) => void (connection.verification.status = 'unverified'),
      ],
      [
        'not-required connection',
        ({ connection }) => void (connection.verification.status = 'not_required'),
      ],
      ['missing secret reference', ({ connection }) => void (connection.secretReference = null)],
      [
        'non-compatible runtime kind',
        ({ connection }) => void (connection.runtimeKind = 'official_api'),
      ],
      [
        'connection id lookalike selection',
        ({ selection }) => void (selection.connectionId = 'ollama:acceptance-matrix-lookalike'),
      ],
      [
        'provider selection drift',
        ({ selection }) => void (selection.requestedProvider = 'ollamI'),
      ],
      [
        'model selection drift',
        ({ selection }) => void (selection.requestedModel = 'qwen3-vl:other'),
      ],
      [
        'started model drift',
        ({ startedSelection }) => void (startedSelection.requestedModel = 'qwen3-vl:other'),
      ],
      ['runtime registry mismatch', ({ registryResolve }) => registryResolve.mockReturnValue({})],
      ['missing model', ({ modelFind }) => modelFind.mockReturnValue(undefined)],
      ['model connection drift', ({ model }) => void (model.connectionId = 'ollama:model-drift')],
      ['model provider drift', ({ model }) => void (model.providerId = 'ollamI')],
      ['model identity drift', ({ model }) => void (model.modelId = 'qwen3-vl:other')],
      [
        'LAN credential',
        ({ credential, profile }) => {
          const lanUrl = 'http://192.168.1.50:11434/v1';
          profile.baseUrl = lanUrl;
          credential['baseUrl'] = lanUrl;
          credential['endpointDigest'] = '0'.repeat(64);
          credential['localConsentDigest'] = '0'.repeat(64);
        },
      ],
      [
        'trusted remote credential',
        ({ credential, profile }) => {
          const remoteUrl = 'https://provider.example/v1';
          profile.baseUrl = remoteUrl;
          credential['baseUrl'] = remoteUrl;
          credential['endpointDigest'] = '0'.repeat(64);
          credential['localConsentDigest'] = '0'.repeat(64);
        },
      ],
    ];

    expect(createHarness().read()).not.toBeNull();
    const compatibleProfile = createHarness();
    compatibleProfile.connection.providerId = 'localai';
    compatibleProfile.connection.displayName = 'LocalAI loopback';
    compatibleProfile.model.providerId = 'localai';
    compatibleProfile.profile.id = 'localai';
    compatibleProfile.profile.displayName = 'LocalAI';
    compatibleProfile.profile.sourceReference = 'https://localai.io/';
    Reflect.deleteProperty(compatibleProfile.profile, 'nativeModelLifecycle');
    compatibleProfile.selection.requestedProvider = 'localai';
    compatibleProfile.startedSelection.requestedProvider = 'localai';
    expect(compatibleProfile.read()).not.toBeNull();
    for (const [name, mutate] of cases) {
      const harness = createHarness();
      mutate(harness);
      expect(harness.read(), name).toBeNull();
    }
  });

  it('denies view_image through all six wired generic callbacks before broker execution', async () => {
    const brokerDispatch = vi.fn();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    const catalogDigest = 'a'.repeat(64);
    const getTurnSnapshot = vi.fn(() => ({ digest: catalogDigest }));
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch, getTurnSnapshot } },
    });
    const originalDispatch = Reflect.get(
      IpcRouter.prototype,
      'dispatchGenericManagedRuntimeTool',
    ) as (
      this: typeof router,
      owner: string,
      taskId: string,
      turnId: string,
      request: unknown,
      signal: AbortSignal,
    ) => Promise<unknown>;
    const dispatch = vi.fn(
      (owner: string, taskId: string, turnId: string, request: unknown, signal: AbortSignal) =>
        originalDispatch.call(router, owner, taskId, turnId, request, signal),
    );
    Object.assign(router, { dispatchGenericManagedRuntimeTool: dispatch });
    const probe = router as unknown as {
      createGenericManagedRuntimeToolHandlers(): {
        cliTeam(
          taskId: string,
          turnId: string,
          request: unknown,
          signal: AbortSignal,
        ): Promise<unknown>;
        teamMcp(
          input: unknown,
          context: {
            taskId: string;
            turnId: string;
            callId: string;
            toolName: string;
            catalogDigest: string;
          },
        ): Promise<unknown>;
        codexRuntime(
          taskId: string,
          turnId: string,
          request: unknown,
          signal: AbortSignal,
        ): Promise<unknown>;
        claudeRuntime(
          taskId: string,
          turnId: string,
          request: unknown,
          signal: AbortSignal,
        ): Promise<unknown>;
        grokRuntime(
          taskId: string,
          turnId: string,
          request: unknown,
          signal: AbortSignal,
        ): Promise<unknown>;
      };
    };
    const callbacks = probe.createGenericManagedRuntimeToolHandlers();
    const signal = new AbortController().signal;
    const directRequest = (owner: string) => ({
      callId: `call-${owner}`,
      toolName: 'view_image',
      arguments: { path: 'image.png' },
    });
    const results = [
      await callbacks.cliTeam('task-cli', 'turn-cli', directRequest('cli-team'), signal),
      await callbacks.teamMcp(
        { path: 'image.png' },
        {
          taskId: 'task-mcp',
          turnId: 'turn-mcp',
          callId: 'call-team-mcp',
          toolName: 'view_image',
          catalogDigest,
        },
      ),
      await callbacks.codexRuntime(
        'task-codex',
        'turn-codex',
        directRequest('codex-runtime'),
        signal,
      ),
      await callbacks.claudeRuntime(
        'task-claude',
        'turn-claude',
        directRequest('claude-runtime'),
        signal,
      ),
      await callbacks.grokRuntime('task-grok', 'turn-grok', directRequest('grok-runtime'), signal),
    ];
    expect(dispatch.mock.calls.map(([owner]) => owner)).toEqual([
      'cli-team',
      'team-mcp',
      'codex-runtime',
      'claude-runtime',
      'grok-runtime',
    ]);
    for (const result of results) {
      expect(result).toMatchObject({
        kind: 'provider_image_tool',
        accepted: false,
        toolMessage: {
          content: expect.stringContaining('VIEW_IMAGE_NOT_PERMITTED'),
        },
      });
      expect(JSON.stringify(result)).not.toContain('data:image/');
    }
    expect(brokerDispatch).not.toHaveBeenCalled();

    const canceled = new AbortController();
    canceled.abort(new Error('canceled before generic image denial'));
    await expect(
      callbacks.codexRuntime(
        'task-canceled',
        'turn-canceled',
        { callId: 'call-canceled', toolName: 'view_image', arguments: { path: 'image.png' } },
        canceled.signal,
      ),
    ).rejects.toThrow('canceled before generic image denial');
    expect(brokerDispatch).not.toHaveBeenCalled();
  });

  it('hands a Workspace image to a CLI runtime whose model takes pictures', async () => {
    const canonical = await canonicalizeProviderToolImage(
      await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#204060' } })
        .png()
        .toBuffer(),
    );
    const stored = {
      rootId: 'root-a',
      rootLabel: 'Workspace',
      path: 'shots/title.png',
      mimeType: canonical.mimeType,
      byteLength: canonical.bytes.byteLength,
      sha256: canonical.sha256,
      dataUrl: `data:image/png;base64,${canonical.bytes.toString('base64')}`,
    };
    const brokerDispatch = vi.fn(async (_request: unknown, _transform?: unknown) => stored);
    const accepted = vi.fn(async () => true);
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
      persistence: { readTurnWorkspaceSetForTask: () => null },
      screenshotPictureAccepted: accepted,
    });
    const call = () =>
      (
        Reflect.get(IpcRouter.prototype, 'dispatchGenericManagedRuntimeTool') as (
          this: typeof router,
          ...args: unknown[]
        ) => Promise<unknown>
      ).call(
        router,
        'claude-runtime',
        'task-1',
        'turn-1',
        { callId: 'call-1', toolName: 'view_image', arguments: { path: 'shots/title.png' } },
        new AbortController().signal,
      );

    const result = (await call()) as { dataUrl: string; sha256: string; byteLength: number };
    expect(brokerDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ providerName: 'view_image', input: { path: 'shots/title.png' } }),
    );
    const bytes = Buffer.from(result.dataUrl.slice(result.dataUrl.indexOf(',') + 1), 'base64');
    expect(result).toMatchObject({
      path: 'shots/title.png',
      byteLength: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 1568, height: 784 });

    accepted.mockResolvedValue(false);
    expect(await call()).toMatchObject({
      accepted: false,
      toolMessage: { content: expect.stringContaining('VIEW_IMAGE_NOT_PERMITTED') },
    });
    expect(brokerDispatch).toHaveBeenCalledOnce();
  });

  it('reports only policy-denied managed Worker calls to the CLI Worker runtime', async () => {
    const denied = new ToolAuthorizationDeniedError({
      decision: 'deny',
      reason: 'permission_denied',
    });
    const observedBindings: unknown[] = [];
    const dispatch = vi.fn(async () => {
      observedBindings.push([...managedWorkerCall.values()][0]?.executionBinding);
      throw observedBindings.length === 1 ? denied : new Error('patch did not apply');
    });
    const cliTeamWorkerRuntime = {
      recordManagedToolDenied: vi.fn(),
      recordManagedToolResult: vi.fn(),
    };
    const managedWorkerCall = new Map();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map([
        [
          'turn-worker',
          {
            taskId: 'task-worker',
            parentTurnId: 'mission-turn',
            executionBinding: { executionId: 'host-execution', agentId: 'host-worker' },
            snapshot: {
              digest: 'd'.repeat(64),
              providerId: 'grok',
              entries: [{ providerName: 'create_file' }, { providerName: 'apply_patch' }],
            },
            workspace: {},
            mutationBindings: new Map(),
            released: new AbortController(),
          },
        ],
      ]),
      managedWorkerCall,
      managedCodingHarness: { broker: { dispatch } },
      cliTeamWorkerRuntime,
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
      ): Promise<unknown>;
    };

    await expect(
      probe.dispatchManagedRuntimeTool(
        'task-worker',
        'turn-worker',
        { callId: 'call-1', toolName: 'create_file', arguments: {} },
        new AbortController().signal,
      ),
    ).rejects.toBe(denied);
    await expect(
      probe.dispatchManagedRuntimeTool(
        'task-worker',
        'turn-worker',
        { callId: 'call-2', toolName: 'apply_patch', arguments: {} },
        new AbortController().signal,
      ),
    ).rejects.toThrow('patch did not apply');

    expect(cliTeamWorkerRuntime.recordManagedToolDenied.mock.calls).toEqual([
      ['turn-worker', 'create_file'],
    ]);
    expect(cliTeamWorkerRuntime.recordManagedToolResult).not.toHaveBeenCalled();
    expect(managedWorkerCall.size).toBe(0);
    expect(observedBindings).toEqual([
      { executionId: 'host-execution', agentId: 'host-worker' },
      { executionId: 'host-execution', agentId: 'host-worker' },
    ]);
  });

  it('contains hostile broker thenable failures inside the provider image bridge', async () => {
    const leak = 'data:image/png;base64,HOSTILE_THENABLE_LEAK';
    const thenable = Object.defineProperty({}, 'then', {
      get: () => {
        throw new Error(leak);
      },
    });
    const brokerDispatch = vi.fn(() => thenable);
    const logger = vi.spyOn(secureLogger, 'error');
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
      ): Promise<unknown>;
    };

    const result = await probe.dispatchManagedRuntimeTool(
      'task-provider-image',
      'turn-provider-image',
      { callId: 'call-hostile', toolName: 'view_image', arguments: { path: 'image.png' } },
      new AbortController().signal,
      new ToolImageBridge(),
    );

    expect(brokerDispatch).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      kind: 'provider_image_tool',
      accepted: false,
      toolMessage: {
        toolCallId: 'call-hostile',
        content: expect.stringContaining('INVALID_TOOL_RESULT'),
      },
    });
    expect(JSON.stringify(result)).not.toContain(leak);
    expect(logger.mock.calls.flat().join('\n')).not.toContain(leak);
    logger.mockRestore();
  });

  it('contains hostile raw image getters without leaking their payload', async () => {
    const leak = 'data:image/png;base64,HOSTILE_RAW_RESULT_LEAK';
    const hostileResult = new Proxy<Record<string, unknown>>(
      {},
      {
        get: () => {
          throw new Error(leak);
        },
      },
    );
    const brokerDispatch = vi.fn(
      async (_request: unknown, consume: (value: unknown) => Promise<unknown>) =>
        consume(hostileResult),
    );
    const errorLogger = vi.spyOn(secureLogger, 'error');
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
      ): Promise<unknown>;
    };

    const result = await probe.dispatchManagedRuntimeTool(
      'task-provider-hostile-raw',
      'turn-provider-hostile-raw',
      { callId: 'call-hostile-raw', toolName: 'view_image', arguments: { path: 'image.png' } },
      new AbortController().signal,
      new ToolImageBridge(),
    );

    expect(result).toMatchObject({
      kind: 'provider_image_tool',
      accepted: false,
      toolMessage: {
        toolCallId: 'call-hostile-raw',
        content: expect.stringContaining('INVALID_TOOL_RESULT'),
      },
    });
    expect(JSON.stringify(result)).not.toContain(leak);
    expect(errorLogger.mock.calls.flat().join('\n')).not.toContain(leak);
    errorLogger.mockRestore();
  });

  it('propagates cancellation while a provider image tool is executing', async () => {
    const controller = new AbortController();
    const cancellation = new Error('turn canceled');
    const brokerDispatch = vi.fn(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(cancellation), { once: true });
        }),
    );
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
      ): Promise<unknown>;
    };

    const pending = probe.dispatchManagedRuntimeTool(
      'task-provider-image-cancel',
      'turn-provider-image-cancel',
      { callId: 'call-cancel', toolName: 'view_image', arguments: { path: 'image.png' } },
      controller.signal,
      new ToolImageBridge(),
    );
    controller.abort();

    await expect(pending).rejects.toBe(cancellation);
    expect(brokerDispatch).toHaveBeenCalledOnce();
  });

  it('discards a valid provider image that resolves after cancellation', async () => {
    const source = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 20, g: 40, b: 60 },
      },
    })
      .png()
      .toBuffer();
    const canonical = await canonicalizeProviderToolImage(source);
    const validResult = {
      path: 'image.png',
      mimeType: canonical.mimeType,
      byteLength: canonical.bytes.byteLength,
      sha256: canonical.sha256,
      dataUrl: `data:${canonical.mimeType};base64,${canonical.bytes.toString('base64')}`,
    };
    const controller = new AbortController();
    const cancellation = new Error('turn canceled after tool completion');
    const brokerDispatch = vi.fn(
      async (_request: unknown, consume: (value: unknown) => Promise<unknown>) => {
        const metadata = await consume(validResult);
        controller.abort(cancellation);
        return metadata;
      },
    );
    const bridge = new ToolImageBridge();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
      ): Promise<unknown>;
    };

    const pending = probe.dispatchManagedRuntimeTool(
      'task-provider-image-late-cancel',
      'turn-provider-image-late-cancel',
      { callId: 'call-late-cancel', toolName: 'view_image', arguments: { path: 'image.png' } },
      controller.signal,
      bridge,
    );
    await expect(pending).rejects.toBe(cancellation);
    expect(bridge.consumeForNextDispatch({ baseMessages: [], directImages: [] }).hasToolImage).toBe(
      false,
    );
  });

  it('commits provider image bytes and publishes their binding before dispatch resolves', async () => {
    const source = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 60, g: 100, b: 140 },
      },
    })
      .png()
      .toBuffer();
    const canonical = await canonicalizeProviderToolImage(source);
    const validResult = {
      path: 'image.png',
      mimeType: canonical.mimeType,
      byteLength: canonical.bytes.byteLength,
      sha256: canonical.sha256,
      dataUrl: `data:${canonical.mimeType};base64,${canonical.bytes.toString('base64')}`,
    };
    const bridge = new ToolImageBridge();
    const events: string[] = [];
    const commit = bridge.commitStaged.bind(bridge);
    vi.spyOn(bridge, 'commitStaged').mockImplementation(() => {
      commit();
      events.push('bytes-committed');
    });
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: {
        broker: {
          dispatch: vi.fn(
            async (_request: unknown, consume: (value: unknown) => Promise<unknown>) =>
              consume(validResult),
          ),
        },
      },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
        publishBinding: () => void,
      ): Promise<unknown>;
    };

    const resolved = probe
      .dispatchManagedRuntimeTool(
        'task-provider-image-atomic',
        'turn-provider-image-atomic',
        { callId: 'call-atomic', toolName: 'view_image', arguments: { path: 'image.png' } },
        new AbortController().signal,
        bridge,
        () => events.push('binding-published'),
      )
      .then((value) => {
        events.push('dispatch-resolved');
        return value;
      });

    await expect(resolved).resolves.toMatchObject({ accepted: true });
    expect(events).toEqual(['bytes-committed', 'binding-published', 'dispatch-resolved']);
    expect(bridge.consumeForNextDispatch({ baseMessages: [], directImages: [] }).hasToolImage).toBe(
      true,
    );
  });

  it('rolls back a staged later image when broker post-processing fails', async () => {
    const firstSource = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 30, g: 50, b: 70 },
      },
    })
      .png()
      .toBuffer();
    const laterSource = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 180, g: 90, b: 20 },
      },
    })
      .png()
      .toBuffer();
    const first = await canonicalizeProviderToolImage(firstSource);
    const later = await canonicalizeProviderToolImage(laterSource);
    const resultFor = (image: typeof first) => ({
      path: 'image.png',
      mimeType: image.mimeType,
      byteLength: image.bytes.byteLength,
      sha256: image.sha256,
      dataUrl: `data:${image.mimeType};base64,${image.bytes.toString('base64')}`,
    });
    const bridge = new ToolImageBridge();
    await bridge.acceptToolResult({
      toolCallId: 'call-a',
      toolName: 'view_image',
      result: resultFor(first),
    });
    const brokerDispatch = vi.fn(
      async (_request: unknown, consume: (value: unknown) => Promise<unknown>) => {
        await consume(resultFor(later));
        throw new Error('post-stage lifecycle failed');
      },
    );
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker: { dispatch: brokerDispatch } },
    });
    const probe = router as unknown as {
      dispatchManagedRuntimeTool(
        taskId: string,
        turnId: string,
        request: unknown,
        signal: AbortSignal,
        bridge: ToolImageBridge,
      ): Promise<unknown>;
    };

    await expect(
      probe.dispatchManagedRuntimeTool(
        'task-provider-image-rollback',
        'turn-provider-image-rollback',
        { callId: 'call-b', toolName: 'view_image', arguments: { path: 'image.png' } },
        new AbortController().signal,
        bridge,
      ),
    ).resolves.toMatchObject({ accepted: false });
    const next = bridge.consumeForNextDispatch({ baseMessages: [], directImages: [] });
    expect(next.messages.at(-1)).toMatchObject({
      inlineImages: [{ base64: first.bytes.toString('base64') }],
    });
    expect(JSON.stringify(next.messages)).not.toContain(later.bytes.toString('base64'));
  });

  it('normalizes Provider-owned tool call ids only in the egress policy projection', () => {
    const callId = 'uR9mF3xP8qT2vW7kL4nB6cD1sH5jA0zE';
    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ callId, name: 'create_file', input: { path: 'proof.txt' } }],
      },
      {
        role: 'tool' as const,
        content: '{"ok":true}',
        toolCallId: callId,
        toolName: 'create_file',
      },
    ];

    const projected = JSON.stringify(providerMessagesForEgressPolicy(messages));
    expect(projected).not.toContain(callId);
    expect(projected).toContain('provider-tool-call-id');
    expect(messages[0]?.toolCalls?.[0]?.callId).toBe(callId);
    expect(messages[1]?.toolCallId).toBe(callId);
  });

  it('keeps a parent Turn authorization alive only while its durable Worker is active', () => {
    const workers = [
      { taskId: 'task-worker', parentTurnId: 'turn-parent' },
      { taskId: 'task-other', parentTurnId: 'turn-other' },
    ];

    expect(authorizationTurnIsActive('turn-active', 'task-worker', 'turn-active', [])).toBe(true);
    expect(authorizationTurnIsActive(null, 'task-worker', 'turn-parent', workers)).toBe(true);
    expect(authorizationTurnIsActive(null, 'task-worker', 'turn-other', workers)).toBe(false);
    expect(authorizationTurnIsActive(null, 'task-worker', 'turn-parent', [])).toBe(false);
  });

  describe('managed Worker catalog owner', () => {
    const graphMissionContextForStub = (() => ({
      workspace: { digest: 'w'.repeat(64) },
      policyEpoch: 7,
    })) as unknown as Parameters<typeof workerManagedCatalogOwner>[1];
    const basePersistence: Record<string, (...args: unknown[]) => unknown> = {
      getActiveTurnId: () => null,
      getTeamMissionForExecution: () => null,
      getGraphTeamMission: () => null,
      ensureGraphMissionSessionTurn: () => 'graph-mission:mission-1',
      ensureSequentialMissionSessionTurn: () => 'team-mission:mission-1',
      getEffectiveWorkspaceSet: () => ({ digest: 'w'.repeat(64) }),
      readTurnWorkspaceSetForTask: () => null,
      getPermissionPolicy: () => ({ policyEpoch: 3 }),
    };
    const persistenceFor = (overrides: Partial<typeof basePersistence>) =>
      ({ ...basePersistence, ...overrides }) as unknown as Parameters<
        typeof workerManagedCatalogOwner
      >[0];

    it('binds a graph Mission Execution to the Mission session Turn without a chat Turn', () => {
      const ensureGraphMissionSessionTurn = vi.fn(() => 'graph-mission:mission-1');
      const owner = workerManagedCatalogOwner(
        persistenceFor({
          getTeamMissionForExecution: () => ({ id: 'mission-1', mode: 'graph' }) as never,
          getGraphTeamMission: () => ({ contextDigest: 'c'.repeat(64) }) as never,
          ensureGraphMissionSessionTurn,
        }),
        graphMissionContextForStub,
        'task-1',
        'execution-1',
      );

      expect(ensureGraphMissionSessionTurn).toHaveBeenCalledWith('task-1', 'mission-1');
      expect(owner.parentTurnId).toBe('graph-mission:mission-1');
      expect(isGraphMissionSessionTurn(owner.parentTurnId)).toBe(true);
      expect(owner.policyEpoch).toBe(7);
      expect(owner.workspaceId).toMatch(/^[0-9a-f]{64}$/);
    });

    it('reuses the same Mission workspace identity for every step of the Mission', () => {
      const persistence = persistenceFor({
        getTeamMissionForExecution: () => ({ id: 'mission-1', mode: 'graph' }) as never,
        getGraphTeamMission: () => ({ contextDigest: 'c'.repeat(64) }) as never,
      });
      const first = workerManagedCatalogOwner(
        persistence,
        graphMissionContextForStub,
        'task-1',
        'execution-1',
      );
      const second = workerManagedCatalogOwner(
        persistence,
        graphMissionContextForStub,
        'task-1',
        'execution-2',
      );

      expect(second).toEqual(first);
    });

    it('keeps sequential Mission steps on their own session after the chat Turn completes', () => {
      const ensureSequentialMissionSessionTurn = vi.fn(() => 'team-mission:mission-1');
      const persistence = persistenceFor({
        getTeamMissionForExecution: (executionId: unknown) =>
          ({
            id: 'mission-1',
            mode: 'sequential',
            state: 'running',
            currentStepOrdinal: executionId === 'execution-1' ? 1 : 2,
            steps: [{ executionId: 'execution-1' }, { executionId: 'execution-2' }],
          }) as never,
        ensureSequentialMissionSessionTurn,
        readTurnWorkspaceSetForTask: () => ({ digest: 'w'.repeat(64) }) as never,
      });
      const first = workerManagedCatalogOwner(
        persistence,
        graphMissionContextForStub,
        'task-1',
        'execution-1',
      );
      const second = workerManagedCatalogOwner(
        persistence,
        graphMissionContextForStub,
        'task-1',
        'execution-2',
      );
      expect(ensureSequentialMissionSessionTurn).toHaveBeenCalledTimes(2);
      expect(first.parentTurnId).toBe('team-mission:mission-1');
      expect(second).toEqual(first);
      expect(first.workspaceId).toMatch(/^[0-9a-f]{64}$/);
      expect(first.policyEpoch).toBe(3);
    });

    it('rejects an old or stopped sequential Mission step before binding its catalog', () => {
      const ensureSequentialMissionSessionTurn = vi.fn();
      const mission = {
        id: 'mission-1',
        mode: 'sequential',
        state: 'running',
        currentStepOrdinal: 2,
        steps: [{ executionId: 'execution-1' }, { executionId: 'execution-2' }],
      };
      const persistence = persistenceFor({
        getTeamMissionForExecution: () => mission as never,
        ensureSequentialMissionSessionTurn,
      });
      expect(() =>
        workerManagedCatalogOwner(persistence, graphMissionContextForStub, 'task-1', 'execution-1'),
      ).toThrow('not on the current running step');
      mission.state = 'completed';
      expect(() =>
        workerManagedCatalogOwner(persistence, graphMissionContextForStub, 'task-1', 'execution-2'),
      ).toThrow('not on the current running step');
      expect(ensureSequentialMissionSessionTurn).not.toHaveBeenCalled();
    });

    it('rejects a changed Task Workspace after the Mission session was sealed', () => {
      const persistence = persistenceFor({
        getTeamMissionForExecution: () =>
          ({
            id: 'mission-1',
            mode: 'sequential',
            state: 'running',
            currentStepOrdinal: 1,
            steps: [{ executionId: 'execution-1' }],
          }) as never,
        readTurnWorkspaceSetForTask: () => ({ digest: 'old' }) as never,
        getEffectiveWorkspaceSet: () => ({ digest: 'new' }) as never,
      });
      expect(() =>
        workerManagedCatalogOwner(persistence, graphMissionContextForStub, 'task-1', 'execution-1'),
      ).toThrow('Workspace snapshot changed');
    });

    it('still refuses a direct Team Worker without a Mission or active chat Turn', () => {
      expect(() =>
        workerManagedCatalogOwner(
          persistenceFor({}),
          graphMissionContextForStub,
          'task-1',
          undefined,
        ),
      ).toThrow('no active parent Turn');
    });

    it('keeps the chat Turn binding for a direct Worker when one is active', () => {
      const owner = workerManagedCatalogOwner(
        persistenceFor({
          getActiveTurnId: () => 'turn-active',
          readTurnWorkspaceSetForTask: () => ({ digest: 'd'.repeat(64) }) as never,
        }),
        graphMissionContextForStub,
        'task-1',
        undefined,
      );

      expect(owner).toEqual({
        parentTurnId: 'turn-active',
        workspaceId: 'd'.repeat(64),
        policyEpoch: 3,
      });
      expect(isGraphMissionSessionTurn(owner.parentTurnId)).toBe(false);
    });
  });

  describe('Mission session Turn lifecycle across steps', () => {
    const prepareWorkerManagedCatalog = Reflect.get(
      IpcRouter.prototype,
      'prepareWorkerManagedCatalog',
    ) as (
      this: unknown,
      kind: 'claude' | 'codex' | 'provider',
      taskId: string,
      runtimeTurnId: string,
      runtimeWorkspace: { primaryRootId: string | null; digest: string; roots: readonly never[] },
      canDelegate: boolean,
      writeScope: 'read-only' | 'workspace-write' | 'full',
      executionId?: string,
    ) => Promise<unknown>;
    const releaseManagedWorkerTurn = Reflect.get(
      IpcRouter.prototype,
      'releaseManagedWorkerTurn',
    ) as (this: unknown, runtimeTurnId: string) => void;

    it('shares one Graph session Turn across steps and reopens it only after the last Worker', async () => {
      const missionTurnId = 'graph-mission:mission-1';
      const started = new Map<string, { revision: number; workspaceId: string | null }>();
      const startTurn = vi.fn(
        (
          input: { taskId: string; turnId: string; workspaceId: string },
          _kind: string,
          _options?: { initialOrdinal: number },
        ) => {
          const snapshot = { revision: started.size + 1, workspaceId: input.workspaceId };
          started.set(`${input.taskId}:${input.turnId}`, snapshot);
          return { ...snapshot, entries: [] };
        },
      );
      const finishTurn = vi.fn((taskId: string, turnId: string) => {
        started.delete(`${taskId}:${turnId}`);
      });
      const turnEnded = vi.fn();
      let lastOrdinal = 0;
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        managedWorkerTurn: new Map(),
        githubActions: new Map(),
        approvalCoordinator: { turnEnded },
        // Every Turn ending reaches the approval coordinator through `notifyTurnEnded`.
        managedCodingHarness: {
          broker: {
            getTurnSnapshot: (taskId: string, turnId: string) => {
              const snapshot = started.get(`${taskId}:${turnId}`);
              return snapshot === undefined ? undefined : { ...snapshot, entries: [] };
            },
          },
          startTurn,
          finishTurn,
        },
        persistence: {
          getActiveTurnId: () => null,
          getTeamMissionForExecution: () => ({ id: 'mission-1', mode: 'graph' }),
          getGraphTeamMission: () => ({ contextDigest: 'c'.repeat(64) }),
          ensureGraphMissionSessionTurn: () => missionTurnId,
          ensureSequentialMissionSessionTurn: () => missionTurnId,
          readTurnWorkspaceSetForTask: () => ({ digest: 'w'.repeat(64) }),
          getTeamByTask: () => ({ id: 'team-1' }),
          getTeamExecution: (id: string) => ({ id, teamId: 'team-1', assigneeAgentId: 'worker-1' }),
          getTeamSnapshot: () => ({ agents: [] }),
          getEffectiveWorkspaceSet: () => ({ source: 'none', roots: [], digest: 'w'.repeat(64) }),
          getEffectiveWorkspaceRootIdentities: () => [],
          getPermissionPolicy: () => ({ policyEpoch: 9 }),
          readManagedToolLastOrdinal: () => lastOrdinal,
          listTeamExecutions: () => [],
        },
      });
      const workspace = { primaryRootId: null, digest: 'x'.repeat(64), roots: [] as never[] };
      const prepare = (runtimeTurnId: string, executionId: string) =>
        prepareWorkerManagedCatalog.call(
          router,
          'claude',
          'task-1',
          runtimeTurnId,
          workspace,
          false,
          'read-only',
          executionId,
        );

      await prepare('runtime-a', 'execution-a');
      await prepare('runtime-b', 'execution-b');
      // Both steps hang off the same Mission session, so the second never re-opens a Turn that
      // the managed broker already has bound.
      expect(startTurn).toHaveBeenCalledTimes(1);
      expect(startTurn.mock.calls[0]![0]).toMatchObject({
        taskId: 'task-1',
        turnId: missionTurnId,
        policyEpoch: 9,
      });
      expect(startTurn.mock.calls[0]![2]).toEqual({ initialOrdinal: 0 });
      expect(
        [...(router['managedWorkerTurn'] as Map<string, { parentTurnId: string }>).values()].map(
          ({ parentTurnId }) => parentTurnId,
        ),
      ).toEqual([missionTurnId, missionTurnId]);

      releaseManagedWorkerTurn.call(router, 'runtime-a');
      expect(finishTurn).not.toHaveBeenCalled();
      expect(turnEnded).not.toHaveBeenCalled();

      releaseManagedWorkerTurn.call(router, 'runtime-b');
      expect(turnEnded).toHaveBeenCalledWith('task-1', missionTurnId, 'finished');
      expect(finishTurn.mock.calls).toEqual([['task-1', missionTurnId]]);

      // The next step of the same Mission starts a fresh session Turn rather than reusing a
      // finished one.
      lastOrdinal = 2;
      await prepare('runtime-c', 'execution-c');
      expect(startTurn).toHaveBeenCalledTimes(2);
      expect(startTurn.mock.calls[1]![0]).toMatchObject({ turnId: missionTurnId });
      expect(startTurn.mock.calls[1]![2]).toEqual({ initialOrdinal: 2 });
    });

    it('closes a sequential Mission broker only after its last Worker releases', () => {
      const finishTurn = vi.fn();
      const turnEnded = vi.fn();
      const parentTurnId = 'team-mission:mission-1';
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        managedWorkerTurn: new Map([
          ['worker-a', { taskId: 'task-1', parentTurnId, released: new AbortController() }],
          ['worker-b', { taskId: 'task-1', parentTurnId, released: new AbortController() }],
        ]),
        persistence: { getActiveTurnId: () => null },
        githubActions: new Map(),
        approvalCoordinator: { turnEnded },
        managedCodingHarness: { finishTurn },
      });
      releaseManagedWorkerTurn.call(router, 'worker-a');
      expect(finishTurn).not.toHaveBeenCalled();
      releaseManagedWorkerTurn.call(router, 'worker-b');
      expect(turnEnded).toHaveBeenCalledWith('task-1', parentTurnId, 'finished');
      expect(finishTurn).toHaveBeenCalledWith('task-1', parentTurnId);
    });

    it('reopens a sequential Mission catalog after its prior step without reusing audit ordinals', async () => {
      const missionTurnId = 'team-mission:mission-1';
      const started = new Map<string, { revision: number; entries: never[] }>();
      const startTurn = vi.fn(
        (_context: unknown, _kind: string, _options: { initialOrdinal: number }) => {
          const snapshot = { revision: 1, entries: [] as never[] };
          started.set(missionTurnId, snapshot);
          return snapshot;
        },
      );
      const finishTurn = vi.fn(() => started.delete(missionTurnId));
      const mission = {
        id: 'mission-1',
        mode: 'sequential',
        state: 'running',
        currentStepOrdinal: 1,
        steps: [{ executionId: 'execution-a' }, { executionId: 'execution-b' }],
      };
      let lastOrdinal = 0;
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        managedWorkerTurn: new Map(),
        githubActions: new Map(),
        approvalCoordinator: { turnEnded: vi.fn() },
        managedCodingHarness: {
          broker: { getTurnSnapshot: () => started.get(missionTurnId) },
          startTurn,
          finishTurn,
        },
        persistence: {
          getActiveTurnId: () => null,
          getTeamByTask: () => ({ id: 'team-1' }),
          getTeamExecution: (id: string) => ({ id, teamId: 'team-1', assigneeAgentId: 'worker-1' }),
          getTeamMissionForExecution: () => mission,
          ensureSequentialMissionSessionTurn: () => missionTurnId,
          readTurnWorkspaceSetForTask: () => ({ digest: 'w'.repeat(64) }),
          getEffectiveWorkspaceSet: () => ({ source: 'none', roots: [], digest: 'w'.repeat(64) }),
          getEffectiveWorkspaceRootIdentities: () => [],
          getPermissionPolicy: () => ({ policyEpoch: 9 }),
          readManagedToolLastOrdinal: () => lastOrdinal,
          listTeamExecutions: () => [],
        },
      });
      const workspace = { primaryRootId: null, digest: 'x'.repeat(64), roots: [] as never[] };
      await prepareWorkerManagedCatalog.call(
        router,
        'provider',
        'task-1',
        'runtime-a',
        workspace,
        false,
        'read-only',
        'execution-a',
      );
      expect(startTurn.mock.calls[0]![2]).toEqual({ initialOrdinal: 0 });
      releaseManagedWorkerTurn.call(router, 'runtime-a');
      mission.currentStepOrdinal = 2;
      lastOrdinal = 2;
      await prepareWorkerManagedCatalog.call(
        router,
        'provider',
        'task-1',
        'runtime-b',
        workspace,
        false,
        'read-only',
        'execution-b',
      );
      expect(startTurn.mock.calls[1]![2]).toEqual({ initialOrdinal: 2 });
      releaseManagedWorkerTurn.call(router, 'runtime-b');
    });
  });

  it('binds Codex Leader auxiliary MCP tools to the same managed catalog and rejects incomplete binding', async () => {
    const memory = vi.fn(async () => ({ queued: true }));
    const draft = vi.fn(async () => ({ draft: true }));
    let allow = false;
    const authorize = vi.fn<ToolAuthorizer>(() =>
      allow
        ? { decision: 'allow', reason: 'synthetic_allow', beforeExecute: () => true }
        : { decision: 'deny', reason: 'synthetic_deny' },
    );
    const harness = new ManagedCodingHarness({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: authorize,
      auxiliary: {
        projectMemoryTarget: () => ({ projectId: 'project-533', projectName: 'Synthetic' }),
        queueProjectMemory: memory,
        installSkill: draft,
        activateSkill: async () => ({ instructions: 'synthetic' }),
      },
    });
    const context = { taskId: 'task-533', turnId: 'turn-533', workspaceId: null, policyEpoch: 1 };
    const snapshot = harness.startTurn(context, 'codex', {
      projectMemory: true,
      skillInstall: true,
    });
    const attachManagedTools = vi.fn(() => true);
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      teamMcpBridge: { attachManagedTools },
      managedWorkerTurn: new Map(),
      managedWorkerCall: new Map(),
      managedCodingHarness: harness,
      persistence: { readTurnWorkspaceSetForTask: () => null },
    });
    const attach = Reflect.get(IpcRouter.prototype, 'attachCodexAuxiliaryMcpTools') as (
      this: typeof router,
      turnId: string,
      teamMcp: RuntimeTeamMcpOption,
      catalog: typeof snapshot,
    ) => RuntimeTeamMcpOption;
    const teamMcp: RuntimeTeamMcpOption = {
      socketPath: 'synthetic-socket',
      token: 'synthetic-token',
      guidance: '',
      toolNames: ['project_memory_remember', 'skill_install', 'team_get_status'],
    };
    const attached = attach.call(router, context.turnId, teamMcp, snapshot);
    expect(attached.managedTools?.map(({ name }) => name)).toEqual([
      'project_memory_remember',
      'skill_install',
    ]);
    expect(attached.toolCatalogDigest).toBe(snapshot.digest);
    expect(attachManagedTools).toHaveBeenCalledWith(
      context.turnId,
      attached.managedTools,
      snapshot.digest,
    );
    const coreOnly = { ...teamMcp, toolNames: ['team_get_status'] as const };
    expect(attach.call(router, context.turnId, coreOnly, snapshot)).toBe(coreOnly);
    expect(attachManagedTools).toHaveBeenCalledTimes(1);

    const handlers = Reflect.get(
      IpcRouter.prototype,
      'createGenericManagedRuntimeToolHandlers',
    ) as (this: typeof router) => {
      teamMcp(
        input: unknown,
        binding: {
          taskId: string;
          turnId: string;
          callId: string;
          toolName: string;
          catalogDigest: string;
        },
      ): Promise<unknown>;
    };
    const call = (toolName: string, catalogDigest: string, callId: string, input: unknown) =>
      Promise.resolve().then(() =>
        handlers.call(router).teamMcp(input, {
          taskId: context.taskId,
          turnId: context.turnId,
          callId,
          toolName,
          catalogDigest,
        }),
      );
    await expect(
      call('project_memory_remember', '0'.repeat(64), 'stale', { content: 'synthetic' }),
    ).rejects.toThrow('Managed tool catalog digest changed');
    await expect(
      call('project_memory_remember', snapshot.digest, 'denied', { content: 'synthetic' }),
    ).rejects.toThrow('synthetic_deny');
    expect(memory).not.toHaveBeenCalled();
    // The native MCP call reaches the same broker, which authorizes it as the Project memory
    // capability rather than external.open (Issue #546).
    expect(authorize.mock.calls[0]![0].entry.requiredCapabilities).toEqual([
      'project.memory.write',
    ]);
    allow = true;
    await expect(
      call('skill_install', snapshot.digest, 'allowed', {
        kind: 'chat',
        skillId: 'synthetic',
        files: [{ path: 'SKILL.md', content: 'synthetic' }],
      }),
    ).resolves.toEqual({ draft: true });
    expect(draft).toHaveBeenCalledOnce();
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorize.mock.calls[1]![0].entry.requiredCapabilities).toEqual(['skill.draft.write']);
    attachManagedTools.mockReturnValue(false);
    expect(() => attach.call(router, context.turnId, teamMcp, snapshot)).toThrow(
      'Codex auxiliary MCP registration is unavailable',
    );
    await harness.dispose();
  });

  it.each(['ask', 'auto', 'full'] as const)(
    'directly permits the managed Skill installer under %s while Project memory still requires approval',
    async (preset: AccessPreset) => {
      const captured: ToolAuthorizationRequest[] = [];
      const harness = new ManagedCodingHarness({
        workspaceFor: () => null,
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: (request) => {
          captured.push(request);
          return { decision: 'deny', reason: 'captured' };
        },
        auxiliary: {
          projectMemoryTarget: () => ({ projectId: 'project-546', projectName: 'Synthetic' }),
          queueProjectMemory: async () => ({ queued: true }),
          installSkill: async () => ({ draft: true }),
          activateSkill: async () => ({ instructions: 'unused' }),
        },
      });
      const context = { taskId: 'task-546', turnId: 'turn-546', workspaceId: null, policyEpoch: 1 };
      harness.startTurn(context, 'codex', { projectMemory: true, skillInstall: true });
      for (const [callId, providerName, input] of [
        ['memory', 'project_memory_remember', { content: 'Use pnpm for installs' }],
        [
          'draft',
          'skill_install',
          { kind: 'chat', skillId: 'synthetic', files: [{ path: 'SKILL.md', content: 'x' }] },
        ],
      ] as const)
        await harness.broker
          .dispatch({ ...context, callId, providerName, input })
          .catch(() => undefined);
      expect(captured).toHaveLength(2);

      const review = vi.fn();
      const autoDecisions: unknown[] = [];
      const router = Object.create(IpcRouter.prototype) as {
        evaluateToolPermission(
          request: ToolAuthorizationRequest,
          capability: string,
        ): Promise<{ decision: string; reason: string }>;
      };
      const expanded = expandAccessPreset(preset);
      Object.assign(router, {
        managedWorkerCall: new Map(),
        autoReviewer: { review },
        publish: () => undefined,
        permissionBroker: {
          getPolicy: () => ({ preset, policyEpoch: 1 }),
          // The Task's preset as the real broker merges it around the lane's own base policy.
          preview: (input: {
            request: Parameters<typeof evaluatePermissionPolicy>[0]['request'];
            basePolicy: Omit<
              Parameters<typeof evaluatePermissionPolicy>[0]['policy'],
              'rememberedGrants' | 'allowRules' | 'approvalPolicy' | 'policyEpoch'
            >;
            now: string;
          }) =>
            evaluatePermissionPolicy({
              request: input.request,
              now: input.now,
              policy: {
                ...input.basePolicy,
                rememberedGrants: [],
                allowRules: expanded.allowRules,
                immutableDeny: expanded.immutableDeny ?? [],
                approvalPolicy: expanded.approvalPolicy,
                ...(expanded.approvalReason === undefined
                  ? {}
                  : { approvalReason: expanded.approvalReason }),
                policyEpoch: 1,
              },
            }),
          commitEvaluation: (_input: unknown, _evaluation: unknown, autoDecision: unknown) => {
            autoDecisions.push(autoDecision);
            return undefined;
          },
        },
      });
      await expect(
        router.evaluateToolPermission(captured[0]!, 'project.memory.write'),
      ).resolves.toMatchObject({
        decision: 'approval_required',
        reason: 'per_call_human_approval_required',
      });
      await expect(
        router.evaluateToolPermission(captured[1]!, 'skill.draft.write'),
      ).resolves.toMatchObject({
        decision: 'allow',
        reason: 'requested_skill_install',
      });
      expect(review).not.toHaveBeenCalled();
      expect(autoDecisions).toEqual([undefined, undefined]);
      await harness.dispose();
    },
  );

  it.each([
    ['high', 'reviewer_escalated_high_risk'],
    ['medium', 'reviewer_escalated_sandbox_full'],
  ] as const)(
    'hands a %s-risk command the Auto reviewer refused to the person, never a final deny (Issue #825)',
    async (risk, reason) => {
      const registry = new ToolRegistry();
      registry.register(
        createToolDefinition({
          toolId: createToolId({
            provider: 'builtin',
            namespace: 'command',
            name: 'run',
            version: '1',
          }),
          providerName: 'run_command',
          kind: 'shell',
          schemaVersion: 1,
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          sideEffect: 'process',
          risk,
          requiredCapabilities: ['shell.execute'],
          executionTarget: 'command-runner',
          implementationKind: 'command-runner',
          priority: 1,
          workspaceBinding: { kind: 'any' },
          providerCompatibility: ['mock'],
        }),
      );
      const entry = registry.createSnapshot({ providerId: 'mock', workspaceId: 'workspace-825' })
        .entries[0]!;
      const workspacePath = await mkdtemp(join(tmpdir(), 'sprint-coder-825-'));
      try {
        const input = await prepareExecutionSpec({
          workspacePath,
          executable: process.execPath,
          argv: ['--version'],
          cwd: '.',
        });
        const request = {
          context: {
            taskId: 'task-825',
            turnId: 'turn-825',
            workspaceId: 'workspace-825',
            policyEpoch: 1,
          },
          callId: 'call-825',
          entry,
          input,
        } as unknown as ToolAuthorizationRequest;
        const decide = async (preset: AccessPreset) => {
          const autoDecisions: unknown[] = [];
          const expanded = expandAccessPreset(preset);
          const router = Object.create(IpcRouter.prototype) as {
            evaluateToolPermission(
              request: ToolAuthorizationRequest,
              capability: string,
            ): Promise<{ decision: string; reason: string }>;
          };
          Object.assign(router, {
            managedWorkerCall: new Map(),
            autoReviewer: AutoReviewer.createProduction(),
            publish: () => undefined,
            permissionBroker: {
              getPolicy: () => ({ preset, policyEpoch: 1 }),
              previewExecutionSpec: (evaluationInput: {
                request: Parameters<typeof evaluatePermissionPolicy>[0]['request'];
                basePolicy: Omit<
                  Parameters<typeof evaluatePermissionPolicy>[0]['policy'],
                  'rememberedGrants' | 'allowRules' | 'approvalPolicy' | 'policyEpoch'
                >;
                now: string;
              }) =>
                evaluatePermissionPolicy({
                  request: evaluationInput.request,
                  now: evaluationInput.now,
                  policy: {
                    ...evaluationInput.basePolicy,
                    rememberedGrants: [],
                    allowRules: expanded.allowRules,
                    immutableDeny: expanded.immutableDeny ?? [],
                    approvalPolicy: expanded.approvalPolicy,
                    ...(expanded.approvalReason === undefined
                      ? {}
                      : { approvalReason: expanded.approvalReason }),
                    policyEpoch: 1,
                  },
                }),
              commitEvaluation: (_input: unknown, _evaluation: unknown, autoDecision: unknown) => {
                autoDecisions.push(autoDecision);
                return undefined;
              },
            },
          });
          return {
            result: await router.evaluateToolPermission(request, 'shell.execute'),
            autoDecisions,
          };
        };

        // Auto is never stricter than Ask: the command reaches the same card, and since Auto
        // decided nothing, no Auto row claims it was denied.
        await expect(decide('auto')).resolves.toEqual({
          result: {
            decision: 'approval_required',
            reason,
            checkProjectSettings: expect.any(Function),
          },
          autoDecisions: [undefined],
        });
        await expect(decide('ask')).resolves.toMatchObject({
          result: { decision: 'approval_required' },
        });
      } finally {
        await rm(workspacePath, { recursive: true, force: true });
      }
    },
  );

  it('keeps the Task grant of an exact desktop-control command, and only that, under Ask and Auto', async () => {
    const registry = new ToolRegistry();
    registry.register(
      createToolDefinition({
        toolId: createToolId({
          provider: 'builtin',
          namespace: 'command',
          name: 'run',
          version: '1',
        }),
        providerName: 'run_command',
        kind: 'shell',
        schemaVersion: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        sideEffect: 'process',
        risk: 'high',
        requiredCapabilities: ['shell.execute'],
        executionTarget: 'command-runner',
        implementationKind: 'command-runner',
        priority: 1,
        workspaceBinding: { kind: 'any' },
        providerCompatibility: ['mock'],
      }),
    );
    const entry = registry.createSnapshot({ providerId: 'mock', workspaceId: 'workspace-ad' })
      .entries[0]!;
    const workspacePath = await mkdtemp(join(tmpdir(), 'sprint-coder-ad-grant-'));
    const desktop = vi.spyOn(desktopControlModule, 'isDesktopControlExecutable');
    try {
      const request = {
        context: {
          taskId: 'task-ad',
          turnId: 'turn-ad',
          workspaceId: 'workspace-ad',
          policyEpoch: 1,
        },
        callId: 'call-ad',
        entry,
        input: await prepareExecutionSpec({
          workspacePath,
          executable: process.execPath,
          argv: ['list-windows'],
          cwd: '.',
        }),
      } as unknown as ToolAuthorizationRequest;
      const decide = async (preset: AccessPreset, reason: string) => {
        const router = Object.create(IpcRouter.prototype) as {
          evaluateToolPermission(
            request: ToolAuthorizationRequest,
            capability: string,
          ): Promise<{ decision: string; reason: string }>;
        };
        Object.assign(router, {
          managedWorkerCall: new Map(),
          autoReviewer: AutoReviewer.createProduction(),
          publish: () => undefined,
          permissionBroker: {
            getPolicy: () => ({ preset, policyEpoch: 1 }),
            // What the policy engine reports for a matched grant or another allow.
            previewExecutionSpec: () => ({
              decision: 'allow',
              reason,
              policyEpoch: 1,
              permit: { id: 'permit' },
            }),
            commitEvaluation: () => undefined,
            revalidate: () => ({ valid: true }),
          },
        });
        return router.evaluateToolPermission(request, 'shell.execute');
      };
      for (const preset of ['ask', 'auto'] as const) {
        desktop.mockReturnValue(true);
        await expect(decide(preset, 'remembered_grant')).resolves.toMatchObject({
          decision: 'allow',
          reason: 'remembered_grant',
        });
        await expect(decide(preset, 'narrow_allow')).resolves.toMatchObject({
          decision: 'approval_required',
        });
        // Every other command keeps being asked again, as before.
        desktop.mockReturnValue(false);
        await expect(decide(preset, 'remembered_grant')).resolves.toMatchObject({
          decision: 'approval_required',
          reason: 'provider_command_requires_explicit_approval',
        });
      }
    } finally {
      desktop.mockRestore();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });

  it('dispatches ordinary Auto workspace reads without a reviewer or an approval card', async () => {
    const root = await realpath(await mkdtemp(join(process.cwd(), '.auto-read-')));
    const review = vi.fn().mockRejectedValue(new Error('unexpected review'));
    try {
      await writeFile(join(root, 'fixture.txt'), 'fixture');
      const workspace: EffectiveWorkspaceSet = {
        source: 'task',
        projectId: null,
        primaryRootId: 'root',
        roots: [
          { rootId: 'root', path: root, label: 'fixture', role: 'primary', status: 'available' },
        ],
        digest: 'b'.repeat(64),
      };
      const router = Object.create(IpcRouter.prototype) as {
        evaluateToolPermission(
          request: ToolAuthorizationRequest,
          capability: Capability,
          signal?: AbortSignal,
        ): Promise<ToolAuthorizationDecision>;
      };
      const commitPermissionEvaluation = vi.fn();
      const publish = vi.fn();
      Object.assign(router, {
        managedWorkerCall: new Map(),
        autoReviewer: { review },
        publish: vi.fn(),
        permissionBroker: new PermissionBroker({
          getPermissionPolicy: () => ({
            preset: 'auto',
            policyEpoch: 1,
            expandedPolicy: expandAccessPreset('auto'),
            revokedCapabilities: [],
          }),
          listPermissionGrants: () => [],
          readTurnWorkspaceSetForTask: () => workspace,
          recordPermissionAudit: vi.fn(),
          commitPermissionEvaluation,
        } as never),
      });
      const coordinator = new ApprovalCoordinator({
        persistence: {
          requestApproval: () => {
            throw new Error('unexpected card');
          },
          getApproval: () => undefined,
          resolveApproval: () => {
            throw new Error('unexpected card');
          },
          cancelPendingApprovalForCall: () => null,
        },
        now: () => new Date().toISOString(),
        expiresAt: () => '2099-01-01T00:00:00.000Z',
        getCurrentPolicyEpoch: () => 1,
        isTurnActive: () => true,
        evaluatePermission: ({ capability, request, signal }) =>
          router.evaluateToolPermission(request, capability, signal),
        publish,
      });
      const harness = new ManagedCodingHarness({
        workspaceFor: () => workspace,
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: (request, control) => coordinator.authorizeTool(request, control),
      });
      const context = {
        taskId: 'task',
        turnId: 'parent-turn',
        workspaceId: workspace.digest,
        policyEpoch: 1,
      };
      harness.startTurn(context, 'codex');
      try {
        for (const [providerName, input, expected] of [
          ['read_file', { path: 'fixture.txt' }, { content: 'fixture' }],
          ['list_workspace', {}, { entries: [{ name: 'fixture.txt' }] }],
          ['search_workspace', { query: 'fixture' }, { matches: [{ path: 'fixture.txt' }] }],
        ] as const) {
          await expect(
            harness.broker.dispatch({ ...context, callId: providerName, providerName, input }),
          ).resolves.toMatchObject(expected);
        }
        expect(review).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(commitPermissionEvaluation).toHaveBeenCalledTimes(3);
        for (const call of commitPermissionEvaluation.mock.calls) {
          expect(call[2]).toMatchObject({ decision: 'allow', reason: 'preset_auto_safe' });
        }
      } finally {
        await harness.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not commit a late review when Stop arrives before a model reply is recorded', async () => {
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const entry = registry.createSnapshot({ providerId: 'mock', workspaceId: 'workspace' })
      .entries[0]!;
    const router = Object.create(IpcRouter.prototype) as {
      evaluateToolPermission(
        request: ToolAuthorizationRequest,
        capability: string,
        signal: AbortSignal,
      ): Promise<unknown>;
    };
    const stop = new AbortController();
    const commitEvaluation = vi.fn();
    const review = vi.fn(async (_request: unknown, signal: AbortSignal) => {
      expect(signal).toBe(stop.signal);
      stop.abort(new Error('Stopped before commit'));
      return { decision: 'allow_once' };
    });
    Object.assign(router, {
      managedWorkerCall: new Map(),
      autoReviewer: { review },
      permissionBroker: {
        getPolicy: () => ({ preset: 'auto', policyEpoch: 1 }),
        previewExecutionSpec: () => ({ decision: 'approval_required', policyEpoch: 1 }),
        commitEvaluation,
      },
    });
    await expect(
      router.evaluateToolPermission(
        {
          context: { taskId: 'task', turnId: 'turn', workspaceId: 'workspace', policyEpoch: 1 },
          callId: 'call',
          entry,
          input: {},
        },
        'shell.execute',
        stop.signal,
      ),
    ).rejects.toThrow('Stopped before commit');
    expect(review).toHaveBeenCalledOnce();
    expect(commitEvaluation).not.toHaveBeenCalled();
  });

  it('consults no Auto reviewer for a desktop-control run that touches no other app', async () => {
    const registry = new ToolRegistry();
    registry.register(
      createToolDefinition({
        toolId: createToolId({
          provider: 'builtin',
          namespace: 'command',
          name: 'run',
          version: '1',
        }),
        providerName: 'run_command',
        kind: 'shell',
        schemaVersion: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        sideEffect: 'process',
        risk: 'high',
        requiredCapabilities: ['shell.execute'],
        executionTarget: 'command-runner',
        implementationKind: 'command-runner',
        priority: 1,
        workspaceBinding: { kind: 'any' },
        providerCompatibility: ['mock'],
      }),
    );
    const entry = registry.createSnapshot({ providerId: 'mock', workspaceId: 'workspace-ad' })
      .entries[0]!;
    const workspacePath = await mkdtemp(join(tmpdir(), 'sprint-coder-ad-inert-'));
    const desktop = vi.spyOn(desktopControlModule, 'isDesktopControlExecutable');
    try {
      const request = {
        context: {
          taskId: 'task-ad',
          turnId: 'turn-ad',
          workspaceId: 'workspace-ad',
          policyEpoch: 1,
        },
        callId: 'call-ad',
        entry,
        input: await prepareExecutionSpec({
          workspacePath,
          executable: process.execPath,
          argv: ['skills', 'get', 'desktop'],
          cwd: '.',
        }),
      } as unknown as ToolAuthorizationRequest;
      const review = vi.fn(async () => {
        throw new Error('reviewer consulted');
      });
      const decide = async (decision: 'approval_required' | 'deny') => {
        const router = Object.create(IpcRouter.prototype) as {
          evaluateToolPermission(
            request: ToolAuthorizationRequest,
            capability: string,
          ): Promise<{ decision: string; reason: string }>;
        };
        Object.assign(router, {
          managedWorkerCall: new Map(),
          autoReviewer: { review },
          publish: () => undefined,
          permissionBroker: {
            getPolicy: () => ({ preset: 'auto', policyEpoch: 1 }),
            previewExecutionSpec: () => ({ decision, reason: 'policy', policyEpoch: 1 }),
            commitEvaluation: () => undefined,
          },
        });
        return router.evaluateToolPermission(request, 'shell.execute');
      };
      // The ApprovalCoordinator allows it without a card; a policy deny stays a deny.
      desktop.mockReturnValue(true);
      await expect(decide('approval_required')).resolves.toMatchObject({
        decision: 'approval_required',
      });
      await expect(decide('deny')).resolves.toMatchObject({ decision: 'deny' });
      expect(review).not.toHaveBeenCalled();
      // Any other executable with the same arguments goes to the reviewer as before.
      desktop.mockReturnValue(false);
      await expect(decide('approval_required')).rejects.toThrow('reviewer consulted');
      expect(review).toHaveBeenCalledTimes(1);
    } finally {
      desktop.mockRestore();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });

  describe('Worker write waiting on an Approval Card when its Worker Turn ends (issue #525)', () => {
    const prepareWorkerManagedCatalog = Reflect.get(
      IpcRouter.prototype,
      'prepareWorkerManagedCatalog',
    ) as (
      this: unknown,
      kind: 'claude' | 'codex' | 'grok' | 'provider',
      taskId: string,
      runtimeTurnId: string,
      runtimeWorkspace: RuntimeWorkspaceSet,
      canDelegate: boolean,
      writeScope: 'read-only' | 'workspace-write' | 'full',
      executionId?: string,
      onApprovalWait?: ApprovalWaitObserver,
      workerId?: string,
    ) => Promise<{ digest: string }>;
    const releaseManagedWorkerTurn = Reflect.get(
      IpcRouter.prototype,
      'releaseManagedWorkerTurn',
    ) as (this: unknown, runtimeTurnId: string) => void;
    const createHandlers = Reflect.get(
      IpcRouter.prototype,
      'createGenericManagedRuntimeToolHandlers',
    ) as (this: unknown) => {
      teamMcp(
        input: unknown,
        context: {
          taskId: string;
          turnId: string;
          callId: string;
          toolName: string;
          catalogDigest: string;
        },
      ): Promise<unknown>;
    };

    /**
     * A Claude/Grok Worker's create_file through Team MCP, on a real ToolBroker whose authorizer
     * holds each call the way a durable Approval Card does. The parent Turn stays active throughout.
     */
    async function workerWriteAwaitingApproval(authorize?: ToolAuthorizer) {
      const registry = new ToolRegistry();
      registry.register(WORKSPACE_CREATE_FILE_TOOL);
      const approvals: Array<(decision: ToolAuthorizationDecision) => void> = [];
      const broker = new ToolBroker(
        registry,
        () => 9,
        authorize ??
          (() =>
            new Promise<ToolAuthorizationDecision>((resolve) => {
              approvals.push(resolve);
            })),
      );
      const execute = vi.fn(async () => ({}));
      broker.registerImplementation({
        toolId: WORKSPACE_CREATE_FILE_TOOL.toolId,
        implementationKind: WORKSPACE_CREATE_FILE_TOOL.implementationKind,
        execute,
      });
      broker.startTurn(
        { taskId: 'task-1', turnId: 'turn-parent', workspaceId: 'workspace-1', policyEpoch: 9 },
        'claude',
      );
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        managedWorkerTurn: new Map(),
        teamCoordinator: {
          runWorkerTool: (_id: string, action: () => Promise<unknown>) => action(),
        },
        managedWorkerCall: new Map(),
        managedCodingHarness: { broker },
        cliTeamWorkerRuntime: {
          recordManagedToolDenied: vi.fn(),
          recordManagedToolResult: vi.fn(),
        },
        persistence: {
          getActiveTurnId: () => 'turn-parent',
          getTeamByTask: () => ({ id: 'team-1' }),
          getTeamExecution: (id: string) => ({ id, teamId: 'team-1', assigneeAgentId: 'worker-1' }),
          getTeamMissionForExecution: () => null,
          readTurnWorkspaceSetForTask: () => null,
          getPermissionPolicy: () => ({ policyEpoch: 9 }),
        },
      });
      const catalog = await prepareWorkerManagedCatalog.call(
        router,
        'claude',
        'task-1',
        'runtime-worker',
        { primaryRootId: null, digest: 'x'.repeat(64), roots: [] },
        false,
        'workspace-write',
      );
      const call = (callId: string) =>
        createHandlers.call(router).teamMcp(
          { path: 'a.txt', content: 'hello' },
          {
            taskId: 'task-1',
            turnId: 'runtime-worker',
            callId,
            toolName: 'create_file',
            catalogDigest: catalog.digest,
          },
        );
      const allow = (index: number) =>
        approvals[index]!({ decision: 'allow', reason: 'test_allow', beforeExecute: () => true });
      return { router, broker, catalog, execute, approvals, call, allow };
    }

    it('古い画面からの Team の操作は、状態が変わっていたと伝える', () => {
      expect(toPublicError(new TeamConflictError())).toMatchObject({
        code: 'OPERATION_CONFLICT',
        userMessage: expect.stringContaining('先に変わっていました'),
      });
    });

    it('担当の道具は、名前と引数を付けて Team の見張りを通し、Leader の道具は通さない', async () => {
      const runWorkerTool = vi.fn((_id: string, action: () => Promise<unknown>) => action());
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        managedWorkerTurn: new Map([['runtime-worker', { workerId: 'worker-1' }]]),
        teamCoordinator: { runWorkerTool },
        dispatchManagedRuntimeTool: async () => ({ content: 'a' }),
      });
      const { cliTeam } = createHandlers.call(router) as unknown as {
        cliTeam(...args: unknown[]): Promise<unknown>;
      };
      const request = { callId: 'c', toolName: 'read_file', arguments: { path: 'a.ts' } };
      const { signal } = new AbortController();
      await expect(cliTeam('task-1', 'runtime-worker', request, signal)).resolves.toEqual({
        content: 'a',
      });
      await cliTeam('task-1', 'leader-turn', request, signal);
      expect(runWorkerTool.mock.calls).toEqual([
        ['worker-1', expect.any(Function), { name: 'read_file', input: { path: 'a.ts' } }],
      ]);
    });

    it('keeps show_image out of every Worker catalog when the main Turn can show images', async () => {
      const harness = new ManagedCodingHarness({
        workspaceFor: () => null,
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: () => ({ decision: 'deny', reason: 'test' }),
        showImage: () => {
          throw new Error('unexpected call');
        },
      });
      const router = Object.assign(Object.create(IpcRouter.prototype), {
        managedWorkerTurn: new Map(),
        managedCodingHarness: harness,
        persistence: {
          getActiveTurnId: () => 'parent',
          readTurnWorkspaceSetForTask: () => ({ digest: 'workspace' }),
          getPermissionPolicy: () => ({ policyEpoch: 1 }),
        },
      });
      try {
        const parent = harness.startTurn(
          { taskId: 'task', turnId: 'parent', workspaceId: 'workspace', policyEpoch: 1 },
          'codex',
        );
        expect(parent.entries.map((entry) => entry.providerName)).toContain('show_image');
        for (const kind of ['codex', 'claude', 'grok', 'provider'] as const) {
          const catalog = await prepareWorkerManagedCatalog.call(
            router,
            kind,
            'task',
            `worker-${kind}`,
            {
              primaryRootId: 'root',
              digest: 'x'.repeat(64),
              roots: [{ rootId: 'root', path: process.cwd(), label: 'Worker', role: 'primary' }],
            },
            false,
            'read-only',
          );
          expect(catalog).toMatchObject({
            entries: expect.arrayContaining([
              expect.objectContaining({ providerName: 'view_image' }),
            ]),
          });
          expect(catalog).not.toMatchObject({
            entries: expect.arrayContaining([
              expect.objectContaining({ providerName: 'show_image' }),
            ]),
          });
        }
      } finally {
        await harness.dispose();
      }
    });

    it('gives the command tool only to a CLI Worker the Leader marked, with the Team cursors on', async () => {
      const registry = new ToolRegistry();
      registry.register(MANAGED_EXEC_COMMAND_TOOL);
      registry.register(UPDATE_PLAN_TOOL);
      const broker = new ToolBroker(
        registry,
        () => 9,
        () => ({ decision: 'deny', reason: 'x' }),
      );
      for (const definition of [MANAGED_EXEC_COMMAND_TOOL, UPDATE_PLAN_TOOL])
        broker.registerImplementation({
          toolId: definition.toolId,
          implementationKind: definition.implementationKind,
          execute: vi.fn(async () => ({})),
        });
      broker.startTurn(
        { taskId: 'task-1', turnId: 'turn-parent', workspaceId: 'workspace-1', policyEpoch: 9 },
        'codex',
      );
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      let directConnection = 'builtin:opencode-cli';
      Object.assign(router, {
        managedWorkerTurn: new Map(),
        managedWorkerCall: new Map(),
        managedCodingHarness: { broker },
        persistence: {
          getActiveTurnId: () => 'turn-parent',
          getTeamByTask: () => ({ id: 'team-1' }),
          getTeamSnapshot: () => ({
            agents: [
              {
                id: 'worker-1',
                kind: 'worker',
                taskId: 'task-1',
                modelSelection: { connectionId: directConnection },
              },
            ],
          }),
          getTeamExecution: (id: string) => ({
            id,
            teamId: 'team-1',
            assigneeAgentId: 'worker-1',
            modelSelection: {
              connectionId: id === 'external-cli' ? 'builtin:opencode-cli' : 'custom-api',
            },
          }),
          getTeamMissionForExecution: () => null,
          readTurnWorkspaceSetForTask: () => null,
          getPermissionPolicy: () => ({ policyEpoch: 9 }),
        },
      });
      const tools = async (
        kind: 'codex' | 'provider',
        executionId: string | undefined,
        workerId: string,
      ) => {
        const catalog = (await prepareWorkerManagedCatalog.call(
          router,
          kind,
          'task-1',
          `runtime-${kind}-${workerId}-${executionId ?? 'none'}`,
          { primaryRootId: null, digest: 'x'.repeat(64), roots: [] },
          false,
          'read-only',
          executionId,
          undefined,
          workerId,
        )) as unknown as { entries: readonly { providerName: string }[] };
        return catalog.entries.map(({ providerName }) => providerName);
      };
      try {
        markDesktopControlWorker('task-1', 'worker-1', 'Explorer');
        // Off: exactly the catalog it had.
        expect(await tools('codex', 'execution-1', 'worker-1')).not.toContain('exec_command');
        configureDesktopControlTeamCursors(true);
        expect(await tools('codex', 'execution-1', 'worker-1')).toEqual([
          'exec_command',
          'update_plan',
        ]);
        expect(await tools('provider', 'external-cli', 'worker-1')).toContain('exec_command');
        expect(await tools('provider', 'external-cli', 'worker-2')).not.toContain('exec_command');
        expect(await tools('provider', undefined, 'worker-1')).toContain('exec_command');
        directConnection = 'custom-api';
        expect(await tools('provider', undefined, 'worker-1')).not.toContain('exec_command');
        // Not for an API Worker, an unmarked Worker, or an execution assigned to someone else.
        expect(await tools('provider', 'execution-1', 'worker-1')).not.toContain('exec_command');
        expect(await tools('codex', undefined, 'worker-2')).not.toContain('exec_command');
        expect(await tools('codex', 'execution-1', 'worker-2')).not.toContain('exec_command');
        // The command tool learns which Worker made a call from Main's binding of the call alone.
        const managedWorkerOf = Reflect.get(IpcRouter.prototype, 'managedWorkerOf') as (
          this: unknown,
          turnId: string,
          callId: string,
        ) => { workerId: string; roots: readonly string[] } | undefined;
        const calls = router['managedWorkerCall'] as Map<string, unknown>;
        // With the roots of the Worker's own Turn (its isolated worktree), bound by Main.
        const worktree = { roots: [{ rootId: 'root-w', path: 'C:\\worktrees\\worker-1' }] };
        calls.set(JSON.stringify(['turn-parent', 'call-1']), {
          workerId: 'worker-1',
          workspace: worktree,
        });
        calls.set(JSON.stringify(['turn-parent', 'call-2']), { workspace: worktree });
        // A binding without its Workspace is an unknown Worker, which nothing is granted to.
        calls.set(JSON.stringify(['turn-parent', 'call-4']), { workerId: 'worker-1' });
        expect(managedWorkerOf.call(router, 'turn-parent', 'call-1')).toEqual({
          workerId: 'worker-1',
          roots: ['C:\\worktrees\\worker-1'],
        });
        expect(managedWorkerOf.call(router, 'turn-parent', 'call-2')).toEqual({
          workerId: '',
          roots: ['C:\\worktrees\\worker-1'],
        });
        expect(managedWorkerOf.call(router, 'turn-parent', 'call-4')).toEqual({
          workerId: '',
          roots: [],
        });
        expect(managedWorkerOf.call(router, 'turn-parent', 'call-3')).toBeUndefined();
      } finally {
        resetDesktopControlSessions();
      }
    });

    it('names the Worker an approval card is for from Main’s binding of the call and the Team’s record', () => {
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      const workspace = { roots: [{ rootId: 'root-w', path: 'C:\\worktrees\\worker-1' }] };
      const get = vi.fn((_taskId: string) => ({
        workers: [
          { id: 'leader-1', role: 'Leader' },
          { id: 'worker-1', role: '確認係' },
          { id: 'worker-2', role: ' 書き\u0007手 ' },
        ],
      }));
      Object.assign(router, {
        managedWorkerCall: new Map<string, unknown>([
          [JSON.stringify(['turn-parent', 'w1']), { workerId: 'worker-1', workspace }],
          [JSON.stringify(['turn-parent', 'w2']), { workerId: 'worker-2', workspace }],
          [JSON.stringify(['turn-parent', 'unbound']), { workspace }],
          [JSON.stringify(['turn-parent', 'gone']), { workerId: 'worker-9', workspace }],
        ]),
        teamCoordinator: { get },
      });
      const requesterOf = Reflect.get(IpcRouter.prototype, 'approvalWorkerRequesterOf') as (
        this: unknown,
        taskId: string,
        turnId: string,
        callId: string,
      ) => { label: string; colorIndex?: number } | undefined;
      const name = (callId: string) => requesterOf.call(router, 'task-1', 'turn-parent', callId);
      try {
        // The Leader's own call (no binding) names nobody, and reads no record.
        expect(name('leader-call')).toBeUndefined();
        expect(get).not.toHaveBeenCalled();
        // A Worker with no desktop mark: its role in the Team's record, cleaned, and no color.
        expect(name('w1')).toEqual({ label: '確認係' });
        expect(name('w2')).toEqual({ label: '書き 手' });
        expect(get).toHaveBeenLastCalledWith('task-1');
        // A Worker Main cannot name is still a Worker, never the Leader.
        expect(name('unbound')).toEqual({ label: 'Worker' });
        expect(name('gone')).toEqual({ label: 'Worker' });
        // A Worker holding desktop control: exactly as its cursor names and colors it.
        configureDesktopControlTeamCursors(true);
        markDesktopControlWorker('task-1', 'worker-9', 'first');
        const marked = markDesktopControlWorker('task-1', 'worker-1', 'カーソルの名前');
        expect(name('w1')).toEqual({ label: 'カーソルの名前', colorIndex: 1 });
        expect(marked).toMatchObject({ worker: { label: 'カーソルの名前', colorIndex: 1 } });
        // Another Task's mark is not this Task's.
        expect(requesterOf.call(router, 'task-2', 'turn-parent', 'w1')).toEqual({
          label: '確認係',
        });
        // A record that cannot be read leaves the card without the role, and nothing else.
        get.mockImplementation(() => {
          throw new Error('record unavailable');
        });
        expect(name('w2')).toEqual({ label: 'Worker' });
        expect(name('w1')).toEqual({ label: 'カーソルの名前', colorIndex: 1 });
      } finally {
        resetDesktopControlSessions();
      }
    });

    it.each(['cli', 'mcp'] as const)(
      'returns nested %s Worker results while retaining the parent authority and capability ceiling',
      async (kind) => {
        const registry = new ToolRegistry();
        const definition = (name: string) =>
          createToolDefinition({
            toolId: createToolId({ provider: 'builtin', namespace: 'nested', name, version: '1' }),
            providerName: name,
            kind: 'search',
            schemaVersion: 1,
            inputSchema: {
              type: 'object',
              properties: { phase: { type: 'string' } },
              required: ['phase'],
              additionalProperties: false,
            },
            outputSchema: { type: 'object' },
            sideEffect: 'none',
            risk: 'low',
            requiredCapabilities: [],
            executionTarget: 'main',
            implementationKind: 'built-in',
            priority: 10,
            workspaceBinding: { kind: 'none' },
            providerCompatibility: ['provider'],
          });
        const parent = definition('parent');
        const child = definition('update_plan');
        registry.register(parent);
        registry.register(child);
        const authorize = vi.fn<ToolAuthorizer>(({ context, input }) => {
          expect(context.turnId).toBe('turn-parent');
          return (input as { phase: string }).phase === 'denied'
            ? { decision: 'deny', reason: 'policy_denied' }
            : { decision: 'allow', reason: 'test_allow' };
        });
        const broker = new ToolBroker(registry, () => 9, authorize);
        const executeChild = vi.fn((input: unknown) => input);
        broker.registerImplementation({
          toolId: parent.toolId,
          implementationKind: 'built-in',
          execute: async () => {
            await expect(call('denied')).rejects.toThrow('policy_denied');
            return await call('recovered');
          },
        });
        broker.registerImplementation({
          toolId: child.toolId,
          implementationKind: 'built-in',
          execute: executeChild,
        });
        broker.startTurn(
          { taskId: 'task-1', turnId: 'turn-parent', workspaceId: null, policyEpoch: 9 },
          'provider',
        );
        const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
        Object.assign(router, {
          managedWorkerTurn: new Map(),
          managedWorkerCall: new Map(),
          managedCodingHarness: { broker },
          cliTeamWorkerRuntime: {
            recordManagedToolDenied: vi.fn(),
            recordManagedToolResult: vi.fn(),
          },
          persistence: {
            getActiveTurnId: () => 'turn-parent',
            getTeamMissionForExecution: () => null,
            readTurnWorkspaceSetForTask: () => null,
            getPermissionPolicy: () => ({ policyEpoch: 9 }),
          },
        });
        const catalog = await prepareWorkerManagedCatalog.call(
          router,
          'provider',
          'task-1',
          'worker-runtime',
          { primaryRootId: null, digest: 'x'.repeat(64), roots: [] },
          false,
          'read-only',
        );
        const handlers = createHandlers.call(router) as ReturnType<typeof createHandlers> & {
          cliTeam(
            taskId: string,
            turnId: string,
            request: {
              callId: string;
              toolName: string;
              arguments: unknown;
              catalogDigest: string;
              resultOrderScope?: object;
            },
            signal: AbortSignal,
          ): Promise<unknown>;
        };
        const signal = new AbortController().signal;
        const dispatchSpy = vi.spyOn(broker, 'dispatch');
        const workerBinding = (router['managedWorkerTurn'] as Map<string, object>).get(
          'worker-runtime',
        );
        const call = (phase: string): Promise<unknown> =>
          kind === 'cli'
            ? handlers.cliTeam(
                'task-1',
                'worker-runtime',
                {
                  callId: phase,
                  toolName: 'update_plan',
                  arguments: { phase },
                  catalogDigest: catalog.digest,
                  resultOrderScope: {},
                },
                signal,
              )
            : handlers.teamMcp(
                { phase },
                {
                  taskId: 'task-1',
                  turnId: 'worker-runtime',
                  callId: phase,
                  toolName: 'update_plan',
                  catalogDigest: catalog.digest,
                },
              );
        let result: unknown;
        const pending = broker
          .dispatch({
            taskId: 'task-1',
            turnId: 'turn-parent',
            callId: 'parent',
            providerName: 'parent',
            input: { phase: 'parent' },
          })
          .then((value) => (result = value));
        await vi.waitFor(() => expect(result).toEqual({ phase: 'recovered' }));
        await pending;
        expect(executeChild).toHaveBeenCalledTimes(1);
        const childCalls = dispatchSpy.mock.calls.filter(
          ([request]) => request.providerName === 'update_plan',
        );
        expect(childCalls).toHaveLength(2);
        for (const [request] of childCalls) expect(request.resultOrderScope).toBe(workerBinding);
        const requestsBefore = authorize.mock.calls.length;
        await expect(
          handlers.cliTeam(
            'other-task',
            'worker-runtime',
            {
              callId: 'worker-adapter-fixture',
              catalogDigest: catalog.digest,
              toolName: 'update_plan',
              arguments: { phase: 'forged' },
            },
            signal,
          ),
        ).rejects.toThrow('task binding');
        await expect(
          handlers.cliTeam(
            'task-1',
            'worker-runtime',
            {
              callId: 'worker-adapter-fixture',
              catalogDigest: 'stale',
              toolName: 'update_plan',
              arguments: { phase: 'forged' },
            },
            signal,
          ),
        ).rejects.toThrow('capability ceiling');
        await expect(
          handlers.cliTeam(
            'task-1',
            'worker-runtime',
            {
              callId: 'worker-adapter-fixture',
              catalogDigest: catalog.digest,
              toolName: 'parent',
              arguments: { phase: 'forged' },
            },
            signal,
          ),
        ).rejects.toThrow('capability ceiling');
        releaseManagedWorkerTurn.call(router, 'worker-runtime');
        await expect(async () => await call('late')).rejects.toThrow();
        expect(authorize).toHaveBeenCalledTimes(requestsBefore);
      },
    );

    it('writes when the card is allowed while the Worker Turn is still running', async () => {
      const { execute, approvals, call, allow } = await workerWriteAwaitingApproval();

      const pending = call('call-1');
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      allow(0);

      await expect(pending).resolves.toEqual({});
      expect(execute).toHaveBeenCalledOnce();
    });

    it('lets 「Task中許可」 on a Worker write card cover the same operation again in this Task, and nothing else (issue #848)', async () => {
      // tmpdir() sits under AppData on Windows, which would classify every file as app-private.
      const base = process.platform === 'win32' ? process.cwd() : tmpdir();
      const root = await realpath(await mkdtemp(join(base, '.sprint-coder-issue-848-')));
      try {
        type Card = {
          id: string;
          taskId: string;
          turnId: string;
          callId: string;
          subjectId: string;
          capability: Capability;
          resource: ResourceSet;
          operation: PermissionOperation;
          providerEgress: 'none';
          sandboxProfile: 'read-only' | 'workspace-write' | 'full';
          specDigest: string;
          policyEpoch: number;
          challenge: string;
          revision: number;
          state: string;
          decision: 'allow_once' | 'allow_task' | 'deny' | null;
        };
        const cards: Card[] = [];
        const grants: SessionGrant[] = [];
        const evaluations: string[] = [];
        const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
        const coordinator = new ApprovalCoordinator({
          persistence: {
            requestApproval: (input) => {
              const card = { ...(input as unknown as Card), revision: 0, state: 'pending' };
              cards.push(card);
              return { approval: card };
            },
            getApproval: (_taskId, approvalId) => cards.find(({ id }) => id === approvalId),
            resolveApproval: (input) => {
              const index = cards.findIndex(({ id }) => id === input.approvalId);
              const card = cards[index]!;
              const resolved = {
                ...card,
                state: 'resolved',
                decision: input.decision,
                revision: 1,
              };
              cards[index] = resolved;
              // The grant SqlitePersistenceClient.resolveApproval saves for `allow_task`: bound to
              // the card's tool, resource, operation and exact content, for this Task only.
              if (input.decision === 'allow_task')
                grants.push(
                  createSessionGrant({
                    id: `grant-${card.id}`,
                    subjectId: card.subjectId,
                    capability: card.capability,
                    resourceSet: card.resource,
                    operations: [card.operation],
                    scope: 'task',
                    expiresAt: '2099-01-01T00:00:00.000Z',
                    policyEpoch: card.policyEpoch,
                    providerEgress: [card.providerEgress],
                    sandboxProfiles: [card.sandboxProfile],
                    executionSpecDigest: card.specDigest,
                  }),
                );
              return { approval: resolved };
            },
            cancelPendingApprovalForCall: () => null,
          },
          now: () => new Date().toISOString(),
          expiresAt: () => '2099-01-01T00:00:00.000Z',
          getCurrentPolicyEpoch: () => 9,
          isTurnActive: () => true,
          evaluatePermission: ({ capability, request }) =>
            (
              router as unknown as {
                evaluateToolPermission(
                  request: ToolAuthorizationRequest,
                  capability: Capability,
                ): Promise<ToolAuthorizationDecision>;
              }
            ).evaluateToolPermission(request, capability),
          revalidateTaskGrant: ({ capability, request }) =>
            (
              router as unknown as {
                revalidateApprovedTaskGrant(
                  request: ToolAuthorizationRequest,
                  capability: Capability,
                ): boolean;
              }
            ).revalidateApprovedTaskGrant(request, capability),
          publish: () => undefined,
        });
        // The harness is wired the way IpcRouter wires it: a Worker call resolves its own sealed
        // Workspace through managedWorkerCall. Reaching `apply` means the write was authorized.
        const managedWorkerCall = new Map<
          string,
          {
            workspace: EffectiveWorkspaceSet;
            mutationBindings: ReadonlyMap<
              string,
              { workspaceKey: string; rootIdentityDigest: string }
            >;
          }
        >();
        const workerCall = (turnId: string, callId: string | undefined) =>
          callId === undefined
            ? undefined
            : managedWorkerCall.get(JSON.stringify([turnId, callId]));
        const applied = vi.fn(async () => {
          throw new Error('edit applied (test stub)');
        });
        const harness = new ManagedCodingHarness({
          workspaceFor: (_taskId, turnId, callId) => workerCall(turnId, callId)?.workspace ?? null,
          rootIdentityFor: (turnId, rootId, callId) =>
            workerCall(turnId, callId)?.mutationBindings.get(rootId)?.rootIdentityDigest,
          mutationBindingFor: (turnId, rootId, callId) =>
            workerCall(turnId, callId)?.mutationBindings.get(rootId),
          policyEpochFor: () => 9,
          authorizer: (request, control) => coordinator.authorizeTool(request, control),
          workspaceEdit: {
            turnWorkspaceSetFor: () => null,
            turnRootMutationBindingsFor: () => new Map(),
            revisions: new FileRevisionRegistry(),
            apply: applied,
            policyEpochFor: () => 9,
          },
        });
        const broker = harness.broker;
        broker.startTurn(
          { taskId: 'task-1', turnId: 'turn-parent', workspaceId: 'workspace-1', policyEpoch: 9 },
          'claude',
        );
        Object.assign(router, {
          managedWorkerTurn: new Map(),
          managedWorkerCall,
          managedCodingHarness: harness,
          cliTeamWorkerRuntime: {
            recordManagedToolDenied: vi.fn(),
            recordManagedToolResult: vi.fn(),
          },
          persistence: {
            getActiveTurnId: () => 'turn-parent',
            getTeamMissionForExecution: () => null,
            readTurnWorkspaceSetForTask: () => null,
            getPermissionPolicy: () => ({ policyEpoch: 9 }),
            listPermissionGrants: () => [...grants],
          },
          autoReviewer: AutoReviewer.createProduction(),
          publish: () => undefined,
          permissionBroker: new PermissionBroker({
            getPermissionPolicy: () => ({
              preset: 'ask',
              policyEpoch: 9,
              expandedPolicy: expandAccessPreset('ask'),
              revokedCapabilities: [],
            }),
            listPermissionGrants: () => [...grants],
            commitPermissionEvaluation: (_taskId: string, _request: unknown, evaluation: never) => {
              evaluations.push((evaluation as { reason: string }).reason);
              return undefined;
            },
            recordPermissionAudit: () => undefined,
          } as never),
        });
        const catalog = await prepareWorkerManagedCatalog.call(
          router,
          'claude',
          'task-1',
          'runtime-worker',
          {
            primaryRootId: 'root-worker',
            digest: 'x'.repeat(64),
            roots: [
              { rootId: 'root-worker', path: root, label: 'Worker', role: 'primary' },
            ] as never[],
          },
          false,
          'workspace-write',
        );
        const write = (callId: string, path: string) =>
          createHandlers.call(router).teamMcp(
            { path, content: 'hello' },
            {
              taskId: 'task-1',
              turnId: 'runtime-worker',
              callId,
              toolName: 'create_file',
              catalogDigest: catalog.digest,
            },
          );
        const decide = (card: Card, decision: 'allow_task' | 'deny') =>
          coordinator.resolve({
            taskId: card.taskId,
            turnId: card.turnId,
            approvalId: card.id,
            decision,
            expectedRevision: card.revision,
            challenge: card.challenge,
            operationId: `operation-${card.id}`,
          });
        const deniedOnItsOwnCard = async (callId: string, path: string, cardCount: number) => {
          const pending = write(callId, path);
          await vi.waitFor(() => expect(cards).toHaveLength(cardCount));
          decide(cards[cardCount - 1]!, 'deny');
          await expect(pending).rejects.toBeInstanceOf(ToolAuthorizationDeniedError);
        };

        // The Worker's first write is asked about on the parent Turn's card, and that card takes
        // 「Task中許可」 (it is not one of the per-call capabilities that refuse it).
        const first = write('call-1', 'a.txt');
        await vi.waitFor(() => expect(cards).toHaveLength(1));
        expect(cards[0]).toMatchObject({ turnId: 'turn-parent', capability: 'workspace.write' });
        expect(applied).not.toHaveBeenCalled();
        decide(cards[0]!, 'allow_task');
        // A failed create reports only that it failed; `applied` is what shows the write got through.
        await expect(first).rejects.toThrow('Workspace tool execution failed');
        expect(applied).toHaveBeenCalledTimes(1);
        expect(grants).toHaveLength(1);

        // The same operation again in this Task goes through without a card, on the Task grant.
        await expect(write('call-2', 'a.txt')).rejects.toThrow('Workspace tool execution failed');
        expect(cards).toHaveLength(1);
        expect(applied).toHaveBeenCalledTimes(2);
        expect(evaluations).toEqual(['approval_policy_ask', 'remembered_grant']);

        // Another file is not covered: it waits on its own card, and a denial writes nothing.
        await deniedOnItsOwnCard('call-3', 'b.txt', 2);
        // Nor is the same file once it has changed: the grant is bound to the file as it was.
        await writeFile(join(root, 'a.txt'), 'changed since the grant\n');
        await deniedOnItsOwnCard('call-4', 'a.txt', 3);
        expect(applied).toHaveBeenCalledTimes(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('does not write when the card is allowed after the Worker Turn was released', async () => {
      const { router, execute, approvals, call, allow } = await workerWriteAwaitingApproval();

      const pending = call('call-1');
      await vi.waitFor(() => expect(approvals).toHaveLength(1));
      releaseManagedWorkerTurn.call(router, 'runtime-worker');
      allow(0);

      await expect(pending).rejects.toThrow('Team Worker Turn ended');
      expect(execute).not.toHaveBeenCalled();
      // A call arriving after the release has no Worker record, and is refused before the broker.
      await expect(Promise.resolve().then(() => call('call-2'))).rejects.toThrow(
        'Managed tool catalog digest changed',
      );
      expect(approvals).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
    });

    it("cancels only the released Worker's card, without counting it as a denied write (issue #572)", async () => {
      type Card = {
        id: string;
        taskId: string;
        turnId: string;
        callId: string;
        policyEpoch: number;
        challenge: string;
        revision: number;
        state: string;
        decision: 'allow_once' | 'allow_task' | 'deny' | null;
      };
      const cards = new Map<string, Card>();
      const cancellations: unknown[] = [];
      const published: { id: string; state: string; event: unknown }[] = [];
      const coordinator = new ApprovalCoordinator({
        persistence: {
          requestApproval: (input) => {
            const card: Card = {
              id: input.id,
              taskId: input.taskId,
              turnId: input.turnId,
              callId: input.callId,
              policyEpoch: input.policyEpoch,
              challenge: input.challenge,
              revision: 0,
              state: 'pending',
              decision: null,
            };
            cards.set(card.id, card);
            return { approval: card, event: { type: 'approval.requested', approvalId: card.id } };
          },
          getApproval: (_taskId, approvalId) => cards.get(approvalId),
          resolveApproval: (input) => {
            const card = cards.get(input.approvalId)!;
            if (card.state !== 'pending') throw new Error('Approval is no longer pending');
            const resolved = { ...card, state: 'resolved', decision: input.decision, revision: 1 };
            cards.set(card.id, resolved);
            return { approval: resolved, event: { type: 'approval.resolved' } };
          },
          cancelPendingApprovalForCall: (input) => {
            cancellations.push(input);
            const card = cards.get(input.approvalId)!;
            if (
              card.taskId !== input.taskId ||
              card.turnId !== input.turnId ||
              card.callId !== input.callId
            )
              throw new Error('Approval does not belong to this tool call');
            if (card.state !== 'pending') return null;
            const canceled = { ...card, state: 'canceled', decision: null, revision: 1 };
            cards.set(card.id, canceled);
            return {
              approval: canceled,
              event: { type: 'approval.canceled', approvalId: card.id },
            };
          },
        },
        now: () => '2026-09-26T00:00:00.000Z',
        expiresAt: () => '2026-09-26T01:00:00.000Z',
        getCurrentPolicyEpoch: () => 9,
        isTurnActive: () => true,
        evaluatePermission: () => 'approval_required',
        publish: (approval, event) =>
          published.push({ id: approval.id, state: approval.state, event }),
      });
      const { router, broker, catalog, execute, call } = await workerWriteAwaitingApproval(
        coordinator.authorizeTool.bind(coordinator),
      );
      // A second Worker of the same Leader Turn, and a call of the Leader's own.
      await prepareWorkerManagedCatalog.call(
        router,
        'claude',
        'task-1',
        'runtime-worker-b',
        { primaryRootId: null, digest: 'x'.repeat(64), roots: [] },
        false,
        'workspace-write',
      );
      const writeA = call('call-1');
      const writeB = createHandlers.call(router).teamMcp(
        { path: 'b.txt', content: 'hello' },
        {
          taskId: 'task-1',
          turnId: 'runtime-worker-b',
          callId: 'call-1',
          toolName: 'create_file',
          catalogDigest: catalog.digest,
        },
      );
      const leader = broker.dispatch({
        taskId: 'task-1',
        turnId: 'turn-parent',
        callId: 'leader-call',
        providerName: 'create_file',
        input: { path: 'c.txt', content: 'hello' },
      });
      // Independent runtime results can now reject before another Worker's result is observed.
      const leaderDenied = expect(leader).rejects.toThrow('Tool authorization deny');
      await vi.waitFor(() => expect(cards.size).toBe(3));
      // The broker call id a Worker call is bound to, as ipc.ts derives it.
      const workerCallId = (runtimeTurnId: string) =>
        `${createHash('sha256').update(runtimeTurnId).digest('hex').slice(0, 16)}:call-1`;
      const cardOf = (callId: string) =>
        [...cards.values()].find((card) => card.callId === callId)!;
      const cardA = cardOf(workerCallId('runtime-worker'));
      const cardB = cardOf(workerCallId('runtime-worker-b'));
      const leaderCard = cardOf('leader-call');
      const recordManagedToolDenied = (
        router['cliTeamWorkerRuntime'] as { recordManagedToolDenied: ReturnType<typeof vi.fn> }
      ).recordManagedToolDenied;

      releaseManagedWorkerTurn.call(router, 'runtime-worker');

      await expect(writeA).rejects.toThrow('Team Worker Turn ended');
      expect(cancellations).toEqual([
        {
          taskId: 'task-1',
          turnId: 'turn-parent',
          approvalId: cardA.id,
          callId: workerCallId('runtime-worker'),
          canceledAt: '2026-09-26T00:00:00.000Z',
        },
      ]);
      expect(cards.get(cardA.id)).toMatchObject({ state: 'canceled', decision: null });
      expect(cards.get(cardB.id)).toMatchObject({ state: 'pending', decision: null });
      expect(cards.get(leaderCard.id)).toMatchObject({ state: 'pending', decision: null });
      expect(published.filter(({ state }) => state === 'canceled')).toEqual([
        {
          id: cardA.id,
          state: 'canceled',
          event: { type: 'approval.canceled', approvalId: cardA.id },
        },
      ]);
      // Withdrawn because the Worker is gone, which is not the user refusing its write.
      expect(recordManagedToolDenied).not.toHaveBeenCalled();

      // The cards left behind are decided and released as before.
      coordinator.resolve({
        taskId: 'task-1',
        turnId: 'turn-parent',
        approvalId: leaderCard.id,
        decision: 'deny',
        expectedRevision: 0,
        challenge: leaderCard.challenge,
        operationId: 'leader-deny',
      });
      releaseManagedWorkerTurn.call(router, 'runtime-worker-b');

      await expect(writeB).rejects.toThrow('Team Worker Turn ended');
      await leaderDenied;
      expect(cards.get(leaderCard.id)).toMatchObject({ state: 'resolved', decision: 'deny' });
      expect(cards.get(cardB.id)).toMatchObject({ state: 'canceled', decision: null });
      expect(recordManagedToolDenied).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

    it("tells each Worker's watchdog about its own calls' cards only, for CLI and Managed Local Workers (issue #573)", async () => {
      type Card = { id: string; turnId: string; callId: string; challenge: string; state: string };
      const cards = new Map<string, Card>();
      const settle = (id: string, state: string) => {
        const card = { ...cards.get(id)!, state };
        cards.set(id, card);
        return {
          approval: { ...card, taskId: 'task-1', policyEpoch: 9, revision: 1, decision: null },
        };
      };
      const coordinator = new ApprovalCoordinator({
        persistence: {
          requestApproval: (input) => {
            cards.set(input.id, { ...input, state: 'pending' });
            return {
              approval: { ...input, state: 'pending', revision: 0, decision: null },
            };
          },
          getApproval: (_taskId, approvalId) => {
            const card = cards.get(approvalId);
            return card === undefined
              ? undefined
              : { ...card, taskId: 'task-1', policyEpoch: 9, revision: 0, decision: null };
          },
          resolveApproval: (input) => ({
            ...settle(input.approvalId, 'resolved'),
            oneTimePermitToken: `permit:${input.approvalId}`,
          }),
          cancelPendingApprovalForCall: (input) => settle(input.approvalId, 'canceled'),
        },
        now: () => '2026-09-26T00:00:00.000Z',
        expiresAt: () => '2026-09-26T01:00:00.000Z',
        getCurrentPolicyEpoch: () => 9,
        isTurnActive: () => true,
        // Policy allows a write to auto.txt outright, so that one raises no card.
        evaluatePermission: ({ request }) =>
          (request.input as { path?: unknown }).path === 'auto.txt'
            ? { decision: 'allow', reason: 'policy_allow', beforeExecute: () => true }
            : 'approval_required',
        publish: () => undefined,
      });
      const { router, broker, execute, call } = await workerWriteAwaitingApproval(
        coordinator.authorizeTool.bind(coordinator),
      );
      const observed = () => {
        const waits = { begun: 0, ended: 0 };
        const observe: ApprovalWaitObserver = () => {
          waits.begun += 1;
          return () => {
            waits.ended += 1;
          };
        };
        return { waits, observe };
      };
      const cli = observed();
      const local = observed();
      const workspace = { primaryRootId: null, digest: 'x'.repeat(64), roots: [] as never[] };
      // Independent CLI Worker Turns retain their own execution's approval observer.
      const cliCatalog = await prepareWorkerManagedCatalog.call(
        router,
        'codex',
        'task-1',
        'runtime-cli',
        workspace,
        false,
        'workspace-write',
        'execution-cli',
        cli.observe,
      );
      const localCatalog = await prepareWorkerManagedCatalog.call(
        router,
        'claude',
        'task-1',
        'execution-local',
        workspace,
        false,
        'workspace-write',
        'execution-local',
        local.observe,
      );
      const handlers = createHandlers.call(router) as unknown as {
        cliTeam(
          taskId: string,
          turnId: string,
          request: { callId: string; toolName: string; arguments: unknown; catalogDigest: string },
          signal: AbortSignal,
        ): Promise<unknown>;
        teamMcp: ReturnType<typeof createHandlers>['teamMcp'];
      };
      const write = (path: string) => ({ path, content: 'hello' });
      const signal = new AbortController().signal;
      const cliCall = (callId: string, path: string) =>
        handlers.cliTeam(
          'task-1',
          'runtime-cli',
          {
            callId,
            toolName: 'create_file',
            arguments: write(path),
            catalogDigest: cliCatalog.digest,
          },
          signal,
        );

      // A write policy allows raises no card, so nothing waits on the user. Calls of one parent Turn
      // finish in the order they came, so this one goes first rather than behind the cards.
      await expect(cliCall('call-auto', 'auto.txt')).resolves.toEqual({});
      expect(cli.waits).toEqual({ begun: 0, ended: 0 });

      // Each call's outcome is taken as it settles, whatever the order its assertion comes in.
      const outcome = (pending: Promise<unknown>) =>
        pending.then(
          () => 'written',
          (error: unknown) => (error as Error).message,
        );
      // The CLI Turn's calls through the Runtime Host (Codex) and through Team MCP (Claude, Grok).
      const cliDirect = outcome(cliCall('call-1', 'a.txt'));
      const cliMcp = outcome(
        handlers.teamMcp(write('b.txt'), {
          taskId: 'task-1',
          turnId: 'runtime-cli',
          callId: 'call-2',
          toolName: 'create_file',
          catalogDigest: cliCatalog.digest,
        }),
      );
      const localWrite = outcome(
        handlers.cliTeam(
          'task-1',
          'execution-local',
          {
            callId: 'worker-adapter-fixture',
            catalogDigest: localCatalog.digest,
            toolName: 'create_file',
            arguments: write('c.txt'),
          },
          signal,
        ),
      );
      // A Worker Turn bound without an observer, and the Leader itself, wait on cards too.
      const unobserved = outcome(call('call-3'));
      const leader = outcome(
        broker.dispatch({
          taskId: 'task-1',
          turnId: 'turn-parent',
          callId: 'leader-call',
          providerName: 'create_file',
          input: write('d.txt'),
        }),
      );
      await vi.waitFor(() => expect(cards.size).toBe(5));
      expect(cli.waits).toEqual({ begun: 2, ended: 0 });
      expect(local.waits).toEqual({ begun: 1, ended: 0 });

      // A wait ends as soon as its card settles, while the call itself still finishes in turn.
      const brokerCallId = (runtimeTurnId: string) =>
        createHash('sha256').update(runtimeTurnId).digest('hex').slice(0, 16);
      const cardOf = (prefix: string) =>
        [...cards.values()].find(({ callId }) => callId.startsWith(prefix))!;
      const decide = (card: Card, decision: 'allow_once' | 'deny') =>
        coordinator.resolve({
          taskId: 'task-1',
          turnId: 'turn-parent',
          approvalId: card.id,
          decision,
          expectedRevision: 0,
          challenge: card.challenge,
          operationId: `decide-${card.id}`,
        });

      decide(cardOf(`${brokerCallId('runtime-cli')}:call-1`), 'allow_once');
      await vi.waitFor(() => expect(cli.waits).toEqual({ begun: 2, ended: 1 }));
      expect(await cliDirect).toBe('written');

      // Releasing the second Worker Turn withdraws its card, ending only its own wait.
      releaseManagedWorkerTurn.call(router, 'execution-local');
      await vi.waitFor(() => expect(local.waits).toEqual({ begun: 1, ended: 1 }));
      expect(cli.waits).toEqual({ begun: 2, ended: 1 });

      decide(cardOf(`${brokerCallId('runtime-cli')}:call-2`), 'deny');
      await vi.waitFor(() => expect(cli.waits).toEqual({ begun: 2, ended: 2 }));

      decide(cardOf('leader-call'), 'deny');
      releaseManagedWorkerTurn.call(router, 'runtime-worker');
      expect(await cliMcp).toContain('Tool authorization deny');
      expect(await localWrite).toContain('Team Worker Turn ended');
      expect(await unobserved).toContain('Team Worker Turn ended');
      expect(await leader).toContain('Tool authorization deny');
      expect(cli.waits).toEqual({ begun: 2, ended: 2 });
      expect(local.waits).toEqual({ begun: 1, ended: 1 });
      expect(execute).toHaveBeenCalledTimes(2);
    });
  });
});

describe('Turn Workspace health gate', () => {
  const workspace: EffectiveWorkspaceSet = {
    source: 'project',
    projectId: 'project-1',
    primaryRootId: 'root-a',
    roots: [
      {
        rootId: 'root-a',
        path: '/workspace/a',
        label: 'a',
        role: 'primary',
        status: 'available',
      },
      {
        rootId: 'root-b',
        path: '/workspace/b',
        label: 'b',
        role: 'secondary',
        status: 'available',
      },
    ],
    digest: 'a'.repeat(64),
  };

  it('accepts only the identities sealed for every root', async () => {
    const expected = new Map([
      ['root-a', 'identity-a'],
      ['root-b', 'identity-b'],
    ]);
    await expect(
      verifyTurnWorkspaceIdentities(workspace, expected, async (path) => ({
        rootIdentityDigest: path.endsWith('/a') ? 'identity-a' : 'identity-b',
      })),
    ).resolves.toBeUndefined();
    await expect(
      verifyTurnWorkspaceIdentities(workspace, expected, async () => ({
        rootIdentityDigest: 'replacement',
      })),
    ).rejects.toThrow('identity changed');
  });

  it('fails closed when an identity is absent or a root cannot be read', async () => {
    await expect(
      verifyTurnWorkspaceIdentities(workspace, new Map([['root-a', 'identity-a']]), async () => ({
        rootIdentityDigest: 'identity-a',
      })),
    ).rejects.toThrow('identity set is incomplete');
    await expect(
      verifyTurnWorkspaceIdentities(
        workspace,
        new Map([
          ['root-a', 'identity-a'],
          ['root-b', 'identity-b'],
        ]),
        async () => {
          throw new Error('ENOENT');
        },
      ),
    ).rejects.toThrow('ENOENT');
  });
});

describe('root-aware file selection', () => {
  const workspace: EffectiveWorkspaceSet = {
    source: 'project',
    projectId: 'project-1',
    primaryRootId: 'root-a',
    roots: [
      {
        rootId: 'root-a',
        path: '/workspace/a',
        label: 'a',
        role: 'primary',
        status: 'available',
      },
      {
        rootId: 'root-b',
        path: '/workspace/b',
        label: 'b',
        role: 'secondary',
        status: 'available',
      },
    ],
    digest: 'b'.repeat(64),
  };

  it('selects an explicit Secondary and rejects unknown roots', () => {
    expect(resolveEffectiveWorkspaceRoot(workspace, 'root-b')?.path).toBe('/workspace/b');
    expect(resolveEffectiveWorkspaceRoot(workspace, 'not-a-root')).toBeNull();
  });

  it('maps replayed legacy requests only to the current Primary', () => {
    expect(resolveEffectiveWorkspaceRoot(workspace, 'legacy-primary')?.rootId).toBe('root-a');
  });
});

function providerTestWorkspace(rootId: string): EffectiveWorkspaceSet {
  return {
    source: 'task',
    projectId: null,
    primaryRootId: rootId,
    roots: [
      {
        rootId,
        path: join(process.cwd(), '.missing-provider-test-workspace'),
        role: 'primary',
        label: 'test workspace',
        status: 'available',
      },
    ],
    digest: 'a'.repeat(64),
  };
}

describe('Provider Team completion and model errors', () => {
  it('fails the real Provider turn before a second execute when final tool-image egress is denied', async () => {
    const taskId = 'task-tool-image-final-deny';
    const turnId = 'turn-tool-image-final-deny';
    const userMessageId = 'message-tool-image-final-deny';
    const connection = {
      id: 'profile:ollama',
      providerId: 'ollama',
      runtimeKind: 'openai_compatible',
      displayName: 'Ollama',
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
    const source = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 30, g: 80, b: 120 },
      },
    })
      .png()
      .toBuffer();
    const canonical = await canonicalizeProviderToolImage(source);
    const toolResult = {
      path: 'fixture.png',
      mimeType: canonical.mimeType,
      byteLength: canonical.bytes.byteLength,
      sha256: canonical.sha256,
      dataUrl: `data:${canonical.mimeType};base64,${canonical.bytes.toString('base64')}`,
    };
    const execute = vi.fn(() =>
      (async function* () {
        yield {
          type: 'tool_call' as const,
          callId: 'call-view-image',
          name: 'view_image',
          input: { path: 'fixture.png' },
        };
        yield { type: 'completed' as const, stopReason: 'tool_calls' };
      })(),
    );
    const runtime = { execute, cancel: vi.fn() };
    const evaluate = vi.fn((input: Record<string, unknown>) => {
      const request = input['request'] as {
        resource: { attachmentByteCount: number; attachmentManifestDigest: string | null };
      };
      return request.resource.attachmentByteCount > 0
        ? {
            decision: 'deny',
            reason: 'test_final_tool_image_denial',
            policyEpoch: 1,
            evaluationTrace: ['test-final-deny'],
          }
        : {
            decision: 'allow',
            reason: 'test_initial_allow',
            policyEpoch: 1,
            evaluationTrace: ['test-initial-allow'],
            permit: { id: 'test-permit' },
          };
    });
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const recordRuntimeFailureDiagnostic = vi.fn(
      (_taskId: string, _turnId: string, diagnostic: { diagnosticId: string }) => diagnostic,
    );
    const finishAndAdvance = vi.fn();
    const dispatchManagedRuntimeTool = vi.fn(
      async (
        _taskId: string,
        _turnId: string,
        request: { callId: string; toolName: string },
        _signal: AbortSignal,
        bridge: ToolImageBridge,
        publishBinding: () => void,
      ) => {
        const accepted = await bridge.acceptToolResult({
          toolCallId: request.callId,
          toolName: request.toolName,
          result: toolResult,
        });
        if (accepted.accepted) publishBinding();
        return Object.freeze({ kind: 'provider_image_tool', ...accepted });
      },
    );
    const ensureProviderEndpointConsent = vi.fn().mockResolvedValue(undefined);
    const requireVerifiedForExecution = vi.fn().mockResolvedValue(connection);
    const resolveProvider = vi.fn(() => runtime);
    const prepareContext = vi.fn(() => ({
      fragments: [
        {
          id: 'current',
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: 'describe the workspace image',
          createdAt: new Date(0).toISOString(),
          messageId: userMessageId,
        },
      ],
      projectItems: [],
      projectSnapshotDigest: null,
    }));
    const prepareProviderTurnImageAttachments = vi.fn(() => undefined);
    const modelFind = vi.fn(() => ({ toolCalling: { value: true } }));
    const startManagedTurn = vi.fn(() => ({
      digest: 'a'.repeat(64),
      providerId: 'ollama',
      entries: [
        {
          providerName: 'view_image',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
      ],
    }));
    const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(fakeRouter, {
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([[turnId, 'provider']]),
      providerAbortByTurn: new Map(),
      providerExecutionIdByTurn: new Map(),
      turnMessageIds: new Map(),
      providerVerification: {
        requireVerifiedForExecution,
      },
      providerRegistry: { resolve: resolveProvider },
      modelCatalog: { find: modelFind },
      permissionBroker: {
        evaluate,
        revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
      },
      persistence: {
        getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
        getProviderConnection: () => connection,
        getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
        getActiveTurnId: () => turnId,
        readTurnWorkspaceSetForTask: () => null,
        changeStage: vi.fn(() => ({ type: 'stage.changed' })),
        recordTurnProgress: vi.fn(() => null),
        appendDelta,
        recordRuntimeFailureDiagnostic,
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      finishAndAdvance,
      ensureProviderEndpointConsent,
      prepareContext,
      prepareProviderTurnImageAttachments,
      providerEgressTrustForConnection: () => 'trusted-local',
      managedCodingHarness: {
        startTurn: startManagedTurn,
        finishTurn: vi.fn(),
      },
      teamCoordinator: { hasUnfinishedTeamWork: () => false },
      applyProviderTurnEvent: vi.fn(),
      captureProviderToolImageBinding: vi.fn().mockResolvedValue({
        connectionDigest: digestCanonical(connection),
      }),
      revalidateProviderToolImageBinding: vi.fn().mockResolvedValue({ trust: 'trusted-local' }),
      providerToolImageStateMatches: vi.fn().mockReturnValue({ connection }),
      dispatchManagedRuntimeTool,
      cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
    });
    const started = {
      turnId,
      text: 'describe the workspace image',
      skills: [],
      event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
      modelSelection: {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
      },
      workspaceSet: providerTestWorkspace('root-a'),
    };
    const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
      this: typeof fakeRouter,
      started: unknown,
      connectionId: string,
      teamTurn: boolean,
      autoSkills: readonly unknown[],
    ) => Promise<void>;

    await startProviderTurn.call(fakeRouter, started, connection.id, false, []);

    expect(
      execute,
      JSON.stringify({
        evaluateCalls: evaluate.mock.calls.length,
        dispatchCalls: dispatchManagedRuntimeTool.mock.calls.length,
        diagnosticCalls: recordRuntimeFailureDiagnostic.mock.calls.length,
        finishCalls: finishAndAdvance.mock.calls,
        ensureCalls: ensureProviderEndpointConsent.mock.calls.length,
        verifyCalls: requireVerifiedForExecution.mock.calls.length,
        prepareContextCalls: prepareContext.mock.calls.length,
        resolveCalls: resolveProvider.mock.calls.length,
        prepareImageCalls: prepareProviderTurnImageAttachments.mock.calls.length,
        modelFindCalls: modelFind.mock.calls.length,
        managedStartCalls: startManagedTurn.mock.calls.length,
      }),
    ).toHaveBeenCalledTimes(1);
    // An API Leader's plain Turn is given no Team tool in its managed catalog.
    expect(startManagedTurn).toHaveBeenCalledWith(
      expect.anything(),
      connection.providerId,
      expect.objectContaining({ teamTools: false }),
    );
    expect(dispatchManagedRuntimeTool).toHaveBeenCalledTimes(1);
    const deniedRequest = evaluate.mock.calls
      .map(([input]) => input['request'] as { resource: Record<string, unknown> })
      .find(({ resource }) => Number(resource['attachmentByteCount']) > 0);
    expect(deniedRequest?.resource).toMatchObject({
      providerTrust: 'trusted-local',
      dataResidency: 'local-device',
      attachmentByteCount: canonical.bytes.byteLength,
      attachmentManifestDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(JSON.stringify(deniedRequest)).not.toContain(canonical.bytes.toString('base64'));
    expect(appendDelta).toHaveBeenCalledWith(
      taskId,
      turnId,
      expect.any(String),
      expect.stringContaining('このターンで実行した操作（1件）は終了しました'),
    );
    expect(appendDelta).toHaveBeenCalledWith(
      taskId,
      turnId,
      expect.any(String),
      expect.stringContaining('画像を安全に送信できなかったため、Providerへの送信を中止しました。'),
    );
    expect(JSON.stringify(appendDelta.mock.calls)).not.toContain('data:image/');
    expect(recordRuntimeFailureDiagnostic).toHaveBeenCalledTimes(1);
    expect(recordRuntimeFailureDiagnostic.mock.calls[0]?.[2]).toMatchObject({
      failureStage: 'provider_error',
      category: 'invalid_request',
      providerCode: 'policy_denied',
      modelPreparation: 'completed',
    });
    expect(finishAndAdvance).toHaveBeenCalledWith(taskId, turnId, 'failed');
  });

  it('sends only the last tool image on request 2 with the direct manifest and never resends it', async () => {
    const taskId = 'task-tool-image-success';
    const turnId = 'turn-tool-image-success';
    const userMessageId = 'message-tool-image-success';
    const connection = {
      id: 'profile:ollama-success',
      providerId: 'ollama',
      runtimeKind: 'openai_compatible',
      displayName: 'Ollama',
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
    const canonicalFor = async (red: number) =>
      canonicalizeProviderToolImage(
        await sharp({
          create: {
            width: 32,
            height: 32,
            channels: 3,
            background: { r: red, g: 50, b: 90 },
          },
        })
          .png()
          .toBuffer(),
      );
    const imageA = await canonicalFor(40);
    const imageB = await canonicalFor(180);
    const resultFor = (image: typeof imageA) => ({
      path: 'fixture.png',
      mimeType: image.mimeType,
      byteLength: image.bytes.byteLength,
      sha256: image.sha256,
      dataUrl: `data:${image.mimeType};base64,${image.bytes.toString('base64')}`,
    });
    const directBytes = Buffer.from('direct-image-fixture');
    const directImage = {
      id: 'direct-1',
      mimeType: 'image/png' as const,
      byteLength: directBytes.byteLength,
      sha256: createHash('sha256').update(directBytes).digest('hex'),
    };
    const directManifest = [
      {
        ...directImage,
        ordinal: 0,
      },
    ];
    const compositeManifest = [
      ...directManifest,
      {
        id: 'tool:call-image-b',
        mimeType: imageB.mimeType,
        byteLength: imageB.bytes.byteLength,
        sha256: imageB.sha256,
      },
    ];
    let ordinal = 0;
    const serializedBodies: Array<ReturnType<typeof openAICompatibleChatCompletionRequest>> = [];
    const execute = vi.fn((_connection: unknown, _request: unknown) => {
      serializedBodies.push(
        openAICompatibleChatCompletionRequest(
          _request as Parameters<typeof openAICompatibleChatCompletionRequest>[0],
          'ollama',
        ),
      );
      ordinal += 1;
      const current = ordinal;
      return (async function* () {
        if (current === 1) {
          yield {
            type: 'tool_call' as const,
            callId: 'call-image-a',
            name: 'view_image',
            input: { path: 'a.png' },
          };
          yield {
            type: 'tool_call' as const,
            callId: 'call-image-b',
            name: 'view_image',
            input: { path: 'b.png' },
          };
          yield { type: 'completed' as const, stopReason: 'tool_calls' };
          return;
        }
        if (current === 2) {
          yield {
            type: 'tool_call' as const,
            callId: 'call-read',
            name: 'read_file',
            input: { path: 'notes.txt' },
          };
          yield { type: 'completed' as const, stopReason: 'tool_calls' };
          return;
        }
        yield { type: 'output_delta' as const, text: 'VISION-731 red circle' };
        yield { type: 'completed' as const, stopReason: 'stop' };
      })();
    });
    const evaluate = vi.fn((_input: Record<string, unknown>) => ({
      decision: 'allow',
      reason: 'test_allow',
      policyEpoch: 1,
      evaluationTrace: ['test-allow'],
      permit: { id: 'test-permit' },
    }));
    const readResult = {
      rootId: 'root-a',
      path: 'notes.txt',
      content: 'first\n\t"quoted"\n',
      revision: { version: 1, tokenId: 'read-reference' },
      truncated: false,
    };
    const recordReadVerification = vi.fn();
    const brokerDispatch = vi.fn(
      async (
        request: { callId: string; providerName: string },
        consume?: (result: unknown) => Promise<unknown>,
      ) => {
        if (request.providerName !== 'view_image') return readResult;
        return consume!(request.callId === 'call-image-a' ? resultFor(imageA) : resultFor(imageB));
      },
    );
    const prepareContext = vi.fn(() => ({
      fragments: [
        {
          id: 'current',
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: 'describe the workspace image',
          createdAt: new Date(0).toISOString(),
          messageId: userMessageId,
        },
      ],
      projectItems: [],
      projectSnapshotDigest: null,
    }));
    const prepareProviderTurnImageAttachments = vi.fn(() => ({
      binding: { kind: 'provider_inline' },
      inlineImages: [{ mimeType: directImage.mimeType, base64: directBytes.toString('base64') }],
      auditImages: [directImage],
      manifestDigest: digestCanonical(directManifest),
      byteCount: directImage.byteLength,
    }));
    const beginProviderSynthesis = vi.fn().mockResolvedValue(undefined);
    const completeProviderTeamTurn = vi.fn().mockResolvedValue('completed');
    const captureProviderToolImageBinding = vi
      .fn()
      .mockResolvedValueOnce({
        connectionDigest: digestCanonical(connection),
        image: 'A',
      })
      .mockResolvedValueOnce({
        connectionDigest: digestCanonical(connection),
        image: 'B',
      });
    const providerToolImageFinalStateMatches = vi.fn().mockReturnValue(true);
    const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(fakeRouter, {
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([[turnId, 'provider']]),
      providerAbortByTurn: new Map(),
      providerExecutionIdByTurn: new Map(),
      turnMessageIds: new Map(),
      managedWorkerTurn: new Map(),
      managedWorkerCall: new Map(),
      providerVerification: { requireVerifiedForExecution: vi.fn().mockResolvedValue(connection) },
      providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
      modelCatalog: { find: vi.fn(() => ({ toolCalling: { value: true } })) },
      permissionBroker: {
        evaluate,
        revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
      },
      persistence: {
        getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
        getProviderConnection: () => connection,
        getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
        getActiveTurnId: () => turnId,
        readTurnWorkspaceSetForTask: () => null,
        recordWorkspaceReadVerification: recordReadVerification,
        changeStage: vi.fn(() => ({ type: 'stage.changed' })),
        recordTurnProgress: vi.fn(() => null),
        appendDelta: vi.fn(() => ({ type: 'message.delta' })),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
      prepareContext,
      prepareProviderTurnImageAttachments,
      providerImageAttachmentStillValid: vi.fn().mockResolvedValue(true),
      providerEgressTrustForConnection: () => 'trusted-local',
      managedCodingHarness: {
        broker: { dispatch: brokerDispatch },
        startTurn: vi.fn(() => ({
          digest: 'a'.repeat(64),
          providerId: 'ollama',
          entries: [
            {
              providerName: 'view_image',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
                additionalProperties: false,
              },
            },
            {
              providerName: 'read_file',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
                additionalProperties: false,
              },
            },
          ],
        })),
        finishTurn: vi.fn(),
      },
      teamCoordinator: { hasUnfinishedTeamWork: () => false },
      applyProviderTurnEvent: vi.fn(),
      captureProviderToolImageBinding,
      revalidateProviderToolImageBinding: vi.fn().mockResolvedValue({ trust: 'trusted-local' }),
      providerToolImageFinalStateMatches,
      beginProviderSynthesis,
      completeProviderTeamTurn,
      cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
    });
    const started = {
      turnId,
      text: 'describe the workspace image',
      skills: [],
      event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
      modelSelection: {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
      },
      workspaceSet: providerTestWorkspace('root-a'),
    };
    const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
      this: typeof fakeRouter,
      started: unknown,
      connectionId: string,
      teamTurn: boolean,
      autoSkills: readonly unknown[],
    ) => Promise<void>;

    await startProviderTurn.call(fakeRouter, started, connection.id, false, []);

    expect(execute).toHaveBeenCalledTimes(3);
    const request2 = execute.mock.calls[1]?.[1] as {
      messages: Array<{
        role?: string;
        toolName?: string;
        content: string;
        inlineImages?: Array<{ base64: string }>;
      }>;
    };
    const request3 = execute.mock.calls[2]?.[1] as typeof request2;
    const readMessage = request3.messages.find((message) => message.toolName === 'read_file');
    expect(readMessage?.role).toBe('tool');
    expect(readMessage?.content.endsWith(readResult.content)).toBe(true);
    expect(JSON.parse(readMessage!.content.split('\n\n')[0]!)).toMatchObject({
      ok: true,
      result: {
        rootId: readResult.rootId,
        revision: readResult.revision,
        contentFormat: 'verbatim_text_below',
      },
    });
    expect(recordReadVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId,
        turnId,
        rootId: readResult.rootId,
        path: readResult.path,
        content: readResult.content,
      }),
    );

    const request2Images = request2.messages.flatMap((message) => message.inlineImages ?? []);
    const request3Images = request3.messages.flatMap((message) => message.inlineImages ?? []);
    expect(request2Images.map(({ base64 }) => base64)).toEqual([
      directBytes.toString('base64'),
      imageB.bytes.toString('base64'),
    ]);
    expect(JSON.stringify(request2)).not.toContain(imageA.bytes.toString('base64'));
    expect(request3Images.map(({ base64 }) => base64)).toEqual([directBytes.toString('base64')]);
    expect(JSON.stringify(request3)).not.toContain(imageB.bytes.toString('base64'));
    const imageUrlsFor = (body: unknown) =>
      ((body as { messages?: Array<{ content?: unknown }> } | undefined)?.messages ?? []).flatMap(
        (message) =>
          Array.isArray(message.content)
            ? (
                message.content as Array<{
                  type?: string;
                  image_url?: { url?: string };
                }>
              ).flatMap((part) =>
                part.type === 'image_url' && typeof part.image_url?.url === 'string'
                  ? [part.image_url.url]
                  : [],
              )
            : [],
      );
    expect(imageUrlsFor(serializedBodies[1])).toEqual([
      `data:${directImage.mimeType};base64,${directBytes.toString('base64')}`,
      `data:${imageB.mimeType};base64,${imageB.bytes.toString('base64')}`,
    ]);
    expect(imageUrlsFor(serializedBodies[2])).toEqual([
      `data:${directImage.mimeType};base64,${directBytes.toString('base64')}`,
    ]);
    const resources = evaluate.mock.calls.map(
      ([input]) => (input as { request: { resource: Record<string, unknown> } }).request.resource,
    );
    expect(resources.map((resource) => resource['attachmentByteCount'])).toEqual([
      directImage.byteLength,
      directImage.byteLength,
      directImage.byteLength + imageB.bytes.byteLength,
      directImage.byteLength,
    ]);
    expect(resources[2]).toMatchObject({
      providerTrust: 'trusted-local',
      attachmentManifestDigest: digestCanonical(compositeManifest),
    });
    for (const index of [0, 1, 3])
      expect(resources[index]).toMatchObject({
        providerTrust: 'trusted-local',
        attachmentManifestDigest: digestCanonical(directManifest),
      });
    expect(brokerDispatch).toHaveBeenCalledTimes(3);
    expect(providerToolImageFinalStateMatches).toHaveBeenCalledWith(
      started,
      expect.objectContaining({ image: 'B' }),
      connection,
    );
    expect(completeProviderTeamTurn).toHaveBeenCalledOnce();
  });

  it('retains image A and stops the Provider Turn when image B is canceled after staging', async () => {
    const taskId = 'task-tool-image-b-canceled';
    const turnId = 'turn-tool-image-b-canceled';
    const userMessageId = 'message-tool-image-b-canceled';
    const connection = {
      id: 'profile:ollama-b-canceled',
      providerId: 'ollama',
      runtimeKind: 'openai_compatible',
      displayName: 'Ollama',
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
    const canonicalFor = async (red: number) =>
      canonicalizeProviderToolImage(
        await sharp({
          create: {
            width: 32,
            height: 32,
            channels: 3,
            background: { r: red, g: 50, b: 90 },
          },
        })
          .png()
          .toBuffer(),
      );
    const imageA = await canonicalFor(40);
    const imageB = await canonicalFor(180);
    const resultFor = (image: typeof imageA) => ({
      path: 'fixture.png',
      mimeType: image.mimeType,
      byteLength: image.bytes.byteLength,
      sha256: image.sha256,
      dataUrl: `data:${image.mimeType};base64,${image.bytes.toString('base64')}`,
    });
    const execute = vi.fn(() =>
      (async function* () {
        yield {
          type: 'tool_call' as const,
          callId: 'call-image-a',
          name: 'view_image',
          input: { path: 'a.png' },
        };
        yield {
          type: 'tool_call' as const,
          callId: 'call-image-b',
          name: 'view_image',
          input: { path: 'b.png' },
        };
        yield { type: 'completed' as const, stopReason: 'tool_calls' };
      })(),
    );
    const evaluate = vi.fn((_input: Record<string, unknown>) => ({
      decision: 'allow',
      reason: 'test_allow',
      policyEpoch: 1,
      evaluationTrace: ['test-allow'],
      permit: { id: 'test-permit' },
    }));
    const cancellation = new Error('image B canceled after staging');
    const providerAbortByTurn = new Map<string, AbortController>();
    const brokerDispatch = vi.fn(
      async (
        request: { callId: string },
        consume?: (result: unknown) => Promise<unknown>,
      ): Promise<unknown> => {
        const accepted = await consume!(
          resultFor(request.callId === 'call-image-a' ? imageA : imageB),
        );
        if (request.callId === 'call-image-b') {
          providerAbortByTurn.get(turnId)!.abort(cancellation);
          throw cancellation;
        }
        return accepted;
      },
    );
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const finishAndAdvance = vi.fn();
    const completeProviderTeamTurn = vi.fn().mockResolvedValue('completed');
    const finishManagedTurn = vi.fn();
    const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(fakeRouter, {
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([[turnId, 'provider']]),
      providerAbortByTurn,
      providerExecutionIdByTurn: new Map(),
      turnMessageIds: new Map(),
      managedWorkerTurn: new Map(),
      managedWorkerCall: new Map(),
      providerVerification: { requireVerifiedForExecution: vi.fn().mockResolvedValue(connection) },
      providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
      modelCatalog: { find: vi.fn(() => ({ toolCalling: { value: true } })) },
      permissionBroker: {
        evaluate,
        revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
      },
      persistence: {
        getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
        getProviderConnection: () => connection,
        getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
        getActiveTurnId: () => turnId,
        readTurnWorkspaceSetForTask: () => null,
        changeStage: vi.fn(() => ({ type: 'stage.changed' })),
        recordTurnProgress: vi.fn(() => null),
        appendDelta,
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      finishAndAdvance,
      ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
      prepareContext: vi.fn(() => ({
        fragments: [
          {
            id: 'current',
            taskId,
            source: 'history',
            trust: 'user',
            tokenEstimate: 1,
            content: 'describe the workspace image',
            createdAt: new Date(0).toISOString(),
            messageId: userMessageId,
          },
        ],
        projectItems: [],
        projectSnapshotDigest: null,
      })),
      prepareProviderTurnImageAttachments: vi.fn(() => undefined),
      providerEgressTrustForConnection: () => 'trusted-local',
      managedCodingHarness: {
        broker: { dispatch: brokerDispatch },
        startTurn: vi.fn(() => ({
          digest: 'a'.repeat(64),
          providerId: 'ollama',
          entries: [
            {
              providerName: 'view_image',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
                additionalProperties: false,
              },
            },
          ],
        })),
        finishTurn: finishManagedTurn,
      },
      teamCoordinator: { hasUnfinishedTeamWork: () => false },
      applyProviderTurnEvent: vi.fn(),
      captureProviderToolImageBinding: vi
        .fn()
        .mockResolvedValueOnce({ connectionDigest: digestCanonical(connection), image: 'A' })
        .mockResolvedValueOnce({ connectionDigest: digestCanonical(connection), image: 'B' }),
      revalidateProviderToolImageBinding: vi.fn().mockResolvedValue({ trust: 'trusted-local' }),
      providerToolImageFinalStateMatches: vi.fn().mockReturnValue(true),
      beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
      completeProviderTeamTurn,
      cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
    });
    const started = {
      turnId,
      text: 'describe the workspace image',
      skills: [],
      event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
      modelSelection: {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
      },
      workspaceSet: providerTestWorkspace('root-a'),
    };
    const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
      this: typeof fakeRouter,
      started: unknown,
      connectionId: string,
      teamTurn: boolean,
      autoSkills: readonly unknown[],
    ) => Promise<void>;
    const originalStage = ToolImageBridge.prototype.stageToolResult;
    let observedBridge: ToolImageBridge | undefined;
    const observeBridge = (bridge: ToolImageBridge): void => {
      observedBridge = bridge;
    };
    const stageSpy = vi
      .spyOn(ToolImageBridge.prototype, 'stageToolResult')
      .mockImplementation(function (
        this: ToolImageBridge,
        input: Parameters<ToolImageBridge['stageToolResult']>[0],
      ) {
        observeBridge(this);
        return originalStage.call(this, input);
      });

    try {
      await startProviderTurn.call(fakeRouter, started, connection.id, false, []);
    } finally {
      stageSpy.mockRestore();
    }

    expect(execute).toHaveBeenCalledOnce();
    expect(brokerDispatch).toHaveBeenCalledTimes(2);
    expect(completeProviderTeamTurn).not.toHaveBeenCalled();
    expect(finishAndAdvance).not.toHaveBeenCalled();
    expect(appendDelta).not.toHaveBeenCalled();
    expect(finishManagedTurn).toHaveBeenCalledOnce();
    const auditResources = evaluate.mock.calls.map(
      ([input]) => (input as { request: { resource: Record<string, unknown> } }).request.resource,
    );
    expect(auditResources.every((resource) => resource['attachmentByteCount'] === 0)).toBe(true);
    expect(JSON.stringify(auditResources)).not.toContain(imageB.sha256);
    const retained = observedBridge!.consumeForNextDispatch({ baseMessages: [], directImages: [] });
    expect(retained.messages.at(-1)).toMatchObject({
      inlineImages: [{ base64: imageA.bytes.toString('base64') }],
    });
    expect(JSON.stringify(retained.messages)).not.toContain(imageB.bytes.toString('base64'));
  });

  it('covers tool-only local and both trusted-remote Provider egress matrix paths', async () => {
    const canonical = await canonicalizeProviderToolImage(
      await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r: 25, g: 125, b: 225 },
        },
      })
        .png()
        .toBuffer(),
    );
    const toolResult = {
      path: 'fixture.png',
      mimeType: canonical.mimeType,
      byteLength: canonical.bytes.byteLength,
      sha256: canonical.sha256,
      dataUrl: `data:${canonical.mimeType};base64,${canonical.bytes.toString('base64')}`,
    };
    const directBytes = Buffer.from('direct-egress-matrix');
    const directImage = {
      id: 'direct-egress',
      mimeType: 'image/png' as const,
      byteLength: directBytes.byteLength,
      sha256: createHash('sha256').update(directBytes).digest('hex'),
    };
    const directManifest = [{ ...directImage, ordinal: 0 }];
    const toolManifest = [
      {
        id: 'tool:call-egress-image',
        mimeType: canonical.mimeType,
        byteLength: canonical.bytes.byteLength,
        sha256: canonical.sha256,
      },
    ];
    const scenarios = [
      { name: 'tool-only local', trust: 'trusted-local' as const, direct: false, tool: true },
      {
        name: 'direct-only trusted-remote',
        trust: 'trusted-remote' as const,
        direct: true,
        tool: false,
      },
      {
        name: 'trusted-remote direct-plus-denied-tool',
        trust: 'trusted-remote' as const,
        direct: true,
        tool: true,
      },
    ];

    for (const [scenarioIndex, scenario] of scenarios.entries()) {
      const taskId = `task-egress-matrix-${scenarioIndex}`;
      const turnId = `turn-egress-matrix-${scenarioIndex}`;
      const userMessageId = `message-egress-matrix-${scenarioIndex}`;
      const connection = {
        id: `profile:ollama-egress-${scenarioIndex}`,
        providerId: 'ollama',
        runtimeKind: 'openai_compatible',
        displayName: scenario.name,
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
      let executeOrdinal = 0;
      const execute = vi.fn(() => {
        executeOrdinal += 1;
        const current = executeOrdinal;
        return (async function* () {
          if (scenario.tool && current === 1) {
            yield {
              type: 'tool_call' as const,
              callId: 'call-egress-image',
              name: 'view_image',
              input: { path: 'fixture.png' },
            };
            yield { type: 'completed' as const, stopReason: 'tool_calls' };
            return;
          }
          yield { type: 'output_delta' as const, text: 'egress matrix complete' };
          yield { type: 'completed' as const, stopReason: 'stop' };
        })();
      });
      const evaluate = vi.fn((_input: Record<string, unknown>) => ({
        decision: 'allow',
        reason: 'test_allow',
        policyEpoch: 1,
        evaluationTrace: ['test-allow'],
        permit: { id: 'test-permit' },
      }));
      const brokerDispatch = vi.fn(
        async (
          _request: unknown,
          consume?: (result: unknown) => Promise<unknown>,
        ): Promise<unknown> => consume?.(toolResult),
      );
      const prepareProviderTurnImageAttachments = vi.fn(() =>
        scenario.direct
          ? {
              binding: { kind: 'provider_inline' },
              inlineImages: [
                { mimeType: directImage.mimeType, base64: directBytes.toString('base64') },
              ],
              auditImages: [directImage],
              manifestDigest: digestCanonical(directManifest),
              byteCount: directImage.byteLength,
            }
          : undefined,
      );
      const completeProviderTeamTurn = vi.fn().mockResolvedValue('completed');
      const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(fakeRouter, {
        canceledRuntimeTurns: new Set<string>(),
        turnRuntimes: new Map([[turnId, 'provider']]),
        providerAbortByTurn: new Map(),
        providerExecutionIdByTurn: new Map(),
        turnMessageIds: new Map(),
        managedWorkerTurn: new Map(),
        managedWorkerCall: new Map(),
        providerVerification: {
          requireVerifiedForExecution: vi.fn().mockResolvedValue(connection),
        },
        providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
        modelCatalog: { find: vi.fn(() => ({ toolCalling: { value: true } })) },
        permissionBroker: {
          evaluate,
          revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
        },
        persistence: {
          getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
          getProviderConnection: () => connection,
          getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
          getActiveTurnId: () => turnId,
          readTurnWorkspaceSetForTask: () => null,
          changeStage: vi.fn(() => ({ type: 'stage.changed' })),
          recordTurnProgress: vi.fn(() => null),
          appendDelta: vi.fn(() => ({ type: 'message.delta' })),
        },
        mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
        publish: vi.fn(),
        ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
        prepareContext: vi.fn(() => ({
          fragments: [
            {
              id: 'current',
              taskId,
              source: 'history',
              trust: 'user',
              tokenEstimate: 1,
              content: 'describe the workspace image',
              createdAt: new Date(0).toISOString(),
              messageId: userMessageId,
            },
          ],
          projectItems: [],
          projectSnapshotDigest: null,
        })),
        prepareProviderTurnImageAttachments,
        providerImageAttachmentStillValid: vi.fn().mockResolvedValue(true),
        providerEgressTrustForConnection: () => scenario.trust,
        managedCodingHarness: {
          broker: { dispatch: brokerDispatch },
          startTurn: vi.fn(() => ({
            digest: 'a'.repeat(64),
            providerId: 'ollama',
            entries: [
              {
                providerName: 'view_image',
                inputSchema: {
                  type: 'object',
                  properties: { path: { type: 'string' } },
                  required: ['path'],
                  additionalProperties: false,
                },
              },
            ],
          })),
          finishTurn: vi.fn(),
        },
        teamCoordinator: { hasUnfinishedTeamWork: () => false },
        applyProviderTurnEvent: vi.fn(),
        captureProviderToolImageBinding: vi
          .fn()
          .mockResolvedValue(
            scenario.trust === 'trusted-local'
              ? { connectionDigest: digestCanonical(connection) }
              : null,
          ),
        revalidateProviderToolImageBinding: vi.fn().mockResolvedValue({ trust: 'trusted-local' }),
        providerToolImageFinalStateMatches: vi.fn().mockReturnValue(true),
        beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
        completeProviderTeamTurn,
        cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
      });
      const started = {
        turnId,
        text: 'describe the workspace image',
        skills: [],
        event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
        modelSelection: {
          connectionId: connection.id,
          requestedProvider: connection.providerId,
          requestedModel: 'qwen3-vl:4b-instruct-q4_K_M',
        },
        workspaceSet: providerTestWorkspace('root-a'),
      };
      const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
        this: typeof fakeRouter,
        started: unknown,
        connectionId: string,
        teamTurn: boolean,
        autoSkills: readonly unknown[],
      ) => Promise<void>;
      await startProviderTurn.call(fakeRouter, started, connection.id, false, []);

      const requests = (execute.mock.calls as unknown[][]).map(
        (call) =>
          call[1] as {
            messages: Array<{
              content: string;
              inlineImages?: Array<{ mimeType: string; base64: string }>;
              toolCallId?: string;
            }>;
          },
      );
      const resources = evaluate.mock.calls.map(
        ([input]) => (input as { request: { resource: Record<string, unknown> } }).request.resource,
      );
      if (scenario.name === 'tool-only local') {
        expect(resources).toHaveLength(3);
        expect(resources.map((resource) => resource['attachmentByteCount'])).toEqual([
          0,
          0,
          canonical.bytes.byteLength,
        ]);
        expect(resources[2]).toMatchObject({
          providerTrust: 'trusted-local',
          attachmentManifestDigest: digestCanonical(toolManifest),
        });
        expect(requests[1]!.messages.flatMap((message) => message.inlineImages ?? [])).toEqual([
          { mimeType: canonical.mimeType, base64: canonical.bytes.toString('base64') },
        ]);
        expect(brokerDispatch).toHaveBeenCalledOnce();
      } else if (scenario.name === 'direct-only trusted-remote') {
        expect(resources).toHaveLength(1);
        expect(resources[0]).toMatchObject({
          providerTrust: 'trusted-remote',
          attachmentByteCount: directImage.byteLength,
          attachmentManifestDigest: digestCanonical(directManifest),
        });
        expect(requests[0]!.messages.flatMap((message) => message.inlineImages ?? [])).toEqual([
          { mimeType: directImage.mimeType, base64: directBytes.toString('base64') },
        ]);
        expect(brokerDispatch).not.toHaveBeenCalled();
      } else {
        expect(resources).toHaveLength(2);
        for (const resource of resources)
          expect(resource).toMatchObject({
            providerTrust: 'trusted-remote',
            attachmentByteCount: directImage.byteLength,
            attachmentManifestDigest: digestCanonical(directManifest),
          });
        expect(brokerDispatch).not.toHaveBeenCalled();
        expect(requests[1]!.messages.flatMap((message) => message.inlineImages ?? [])).toEqual([
          { mimeType: directImage.mimeType, base64: directBytes.toString('base64') },
        ]);
        const rejection = requests[1]!.messages.find(
          (message) => message.toolCallId === 'call-egress-image',
        );
        expect(JSON.parse(rejection!.content)).toEqual({
          ok: false,
          error: {
            code: 'VIEW_IMAGE_NOT_PERMITTED',
            message:
              'この接続では、AI に画像を渡せません。見た目は、画像の大きさや色を調べるコマンドで確かめるか、利用者に見てもらってください。',
          },
        });
        expect(JSON.stringify(requests)).not.toContain(canonical.bytes.toString('base64'));
      }
      expect(completeProviderTeamTurn, scenario.name).toHaveBeenCalledOnce();
    }
  });

  it('accepts coherent trusted-local profiles and discards every model-preparation drift', async () => {
    const cases: ReadonlyArray<readonly [string, (state: Record<string, unknown>) => void]> = [
      [
        'connection enabled',
        (state) => void ((state['connection'] as Record<string, unknown>)['enabled'] = false),
      ],
      [
        'connection runtime kind',
        (state) =>
          void ((state['connection'] as Record<string, unknown>)['runtimeKind'] = 'official_api'),
      ],
      [
        'connection provider id',
        (state) => void ((state['connection'] as Record<string, unknown>)['providerId'] = 'ollamI'),
      ],
      [
        'connection secret reference',
        (state) => {
          const connection = state['connection'] as Record<string, unknown>;
          const secrets = state['secrets'] as Map<string, string>;
          const newReference = 'provider-secret:00000000-0000-4000-8000-000000000022';
          const newBaseUrl = 'http://127.0.0.1:11435/v1';
          const newEndpointDigest = new ProviderEndpointPolicy().digestForBaseUrl(newBaseUrl);
          secrets.set(
            newReference,
            JSON.stringify({
              baseUrl: newBaseUrl,
              endpointDigest: newEndpointDigest,
              localConsentDigest: newEndpointDigest,
            }),
          );
          connection['secretReference'] = newReference;
        },
      ],
      [
        'connection verification status',
        (state) =>
          void ((
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >
          )['status'] = 'unverified'),
      ],
      [
        'connection verification expiry',
        (state) =>
          void ((
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >
          )['expiresAt'] = new Date(Date.now() - 1).toISOString()),
      ],
      [
        'connection updatedAt',
        (state) =>
          void ((state['connection'] as Record<string, unknown>)['updatedAt'] = new Date(
            9,
          ).toISOString()),
      ],
      [
        'task model selection',
        (state) =>
          void ((state['selection'] as Record<string, unknown>)['requestedModel'] = 'vision-drift'),
      ],
      [
        'model catalog revision',
        (state) => void ((state['modelCatalog'] as Record<string, unknown>)['revision'] = 8),
      ],
      [
        'model identity',
        (state) => void ((state['model'] as Record<string, unknown>)['modelId'] = 'vision-drift'),
      ],
      [
        'profile protocol',
        (state) => void ((state['profile'] as Record<string, unknown>)['protocol'] = 'responses'),
      ],
      [
        'profile base URL',
        (state) =>
          void ((state['profile'] as Record<string, unknown>)['baseUrl'] =
            'http://127.0.0.1:11435/v1'),
      ],
      [
        'profile configurable flag',
        (state) =>
          void ((state['profile'] as Record<string, unknown>)['baseUrlConfigurable'] = false),
      ],
      [
        'profile authentication',
        (state) =>
          void ((
            (state['profile'] as Record<string, unknown>)['authentication'] as Record<
              string,
              unknown
            >
          )['scheme'] = 'Token'),
      ],
      [
        'profile required credentials',
        (state) =>
          void ((state['profile'] as Record<string, unknown>)['requiredCredentialFields'] = [
            'api_key',
          ]),
      ],
      [
        'profile native lifecycle',
        (state) =>
          void Reflect.deleteProperty(
            state['profile'] as Record<string, unknown>,
            'nativeModelLifecycle',
          ),
      ],
      [
        'capability false',
        (state) => void ((state['capability'] as Record<string, unknown>)['value'] = false),
      ],
      [
        'capability unknown',
        (state) => void ((state['capability'] as Record<string, unknown>)['value'] = null),
      ],
      [
        'capability revision',
        (state) =>
          void ((state['capability'] as Record<string, unknown>)['revision'] = 'vision-drift'),
      ],
      [
        'capability stale',
        (state) =>
          void ((state['capability'] as Record<string, unknown>)['capturedAtMs'] =
            Date.now() - 5_001),
      ],
      [
        'lexical execution connection',
        (state) => {
          const executionConnection = state['executionConnection'] as Record<string, unknown>;
          const secrets = state['secrets'] as Map<string, string>;
          const remoteReference = 'provider-secret:00000000-0000-4000-8000-000000000023';
          const remoteBaseUrl = 'https://vision.example/v1';
          const remoteEndpointDigest = new ProviderEndpointPolicy().digestForBaseUrl(remoteBaseUrl);
          executionConnection['displayName'] = 'Lexical trusted-remote A';
          executionConnection['secretReference'] = remoteReference;
          secrets.set(
            remoteReference,
            JSON.stringify({
              baseUrl: remoteBaseUrl,
              endpointDigest: remoteEndpointDigest,
              localConsentDigest: remoteEndpointDigest,
            }),
          );
        },
      ],
      [
        'dns wait connection',
        (state) => void ((state['connection'] as Record<string, unknown>)['enabled'] = false),
      ],
      [
        'dns wait registry profile',
        (state) => void ((state['profile'] as Record<string, unknown>)['protocol'] = 'responses'),
      ],
      [
        'dns wait capability false',
        (state) => void ((state['capability'] as Record<string, unknown>)['value'] = false),
      ],
      [
        'dns wait capability unknown',
        (state) => void ((state['capability'] as Record<string, unknown>)['value'] = null),
      ],
      [
        'dns wait capability revision',
        (state) =>
          void ((state['capability'] as Record<string, unknown>)['revision'] = 'dns-drift'),
      ],
      [
        'final capability wait connection',
        (state) => void ((state['connection'] as Record<string, unknown>)['enabled'] = false),
      ],
      [
        'final capability wait task selection',
        (state) =>
          void ((state['selection'] as Record<string, unknown>)['requestedModel'] = 'vision-drift'),
      ],
      [
        'final capability wait registry profile',
        (state) =>
          void ((state['profile'] as Record<string, unknown>)['baseUrlConfigurable'] = false),
      ],
    ];

    const editCredential = (
      state: Record<string, unknown>,
      edit: (credential: Record<string, unknown>) => void,
    ): void => {
      const connection = state['connection'] as Record<string, unknown>;
      const secrets = state['secrets'] as Map<string, string>;
      const reference = String(connection['secretReference']);
      const credential = JSON.parse(secrets.get(reference)!) as Record<string, unknown>;
      edit(credential);
      secrets.set(reference, JSON.stringify(credential));
    };
    const acceptanceNames = new Set([
      'connection enabled',
      'connection runtime kind',
      'connection provider id',
      'connection verification status',
      'connection verification expiry',
      'profile protocol',
      'capability false',
      'capability unknown',
      'capability stale',
    ]);
    const acceptanceCases: ReadonlyArray<
      readonly [string, (state: Record<string, unknown>) => void]
    > = [
      ...cases.filter(([name]) => acceptanceNames.has(name)),
      [
        'verification not required',
        (state) =>
          void ((
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >
          )['status'] = 'not_required'),
      ],
      [
        'verification timestamp missing',
        (state) =>
          void Reflect.deleteProperty(
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >,
            'verifiedAt',
          ),
      ],
      [
        'verification timestamp invalid',
        (state) =>
          void ((
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >
          )['verifiedAt'] = 'not-a-date'),
      ],
      [
        'verification timestamp future',
        (state) =>
          void ((
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >
          )['verifiedAt'] = new Date(Date.now() + 60_000).toISOString()),
      ],
      [
        'verification expiry equals verified',
        (state) => {
          const verification = (state['connection'] as Record<string, unknown>)[
            'verification'
          ] as Record<string, unknown>;
          verification['expiresAt'] = verification['verifiedAt'];
        },
      ],
      [
        'credential resolution failure',
        (state) => {
          const connection = state['connection'] as Record<string, unknown>;
          (state['secrets'] as Map<string, string>).delete(String(connection['secretReference']));
        },
      ],
      [
        'credential endpoint digest missing',
        (state) => editCredential(state, (credential) => void delete credential['endpointDigest']),
      ],
      [
        'credential endpoint digest mismatch',
        (state) =>
          editCredential(
            state,
            (credential) => void (credential['endpointDigest'] = '0'.repeat(64)),
          ),
      ],
      [
        'credential consent digest missing',
        (state) =>
          editCredential(state, (credential) => void delete credential['localConsentDigest']),
      ],
      [
        'credential consent digest mismatch',
        (state) =>
          editCredential(
            state,
            (credential) => void (credential['localConsentDigest'] = '0'.repeat(64)),
          ),
      ],
      [
        'credential required field missing',
        (state) =>
          void ((state['profile'] as Record<string, unknown>)['requiredCredentialFields'] = [
            'api_key',
          ]),
      ],
      [
        'credential LAN endpoint',
        (state) =>
          editCredential(state, (credential) => {
            const url = 'https://192.168.1.2/v1';
            const digest = new ProviderEndpointPolicy().digestForBaseUrl(url);
            credential['baseUrl'] = url;
            credential['endpointDigest'] = digest;
            credential['localConsentDigest'] = digest;
          }),
      ],
      [
        'credential trusted remote endpoint',
        (state) =>
          editCredential(state, (credential) => {
            const url = 'https://vision.example/v1';
            const digest = new ProviderEndpointPolicy().digestForBaseUrl(url);
            credential['baseUrl'] = url;
            credential['endpointDigest'] = digest;
            credential['localConsentDigest'] = digest;
          }),
      ],
      [
        'coherent non-Ollama trusted-local profile',
        (state) => {
          const connection = state['connection'] as Record<string, unknown>;
          const executionConnection = state['executionConnection'] as Record<string, unknown>;
          const model = state['model'] as Record<string, unknown>;
          const profile = state['profile'] as Record<string, unknown>;
          const selection = state['selection'] as Record<string, unknown>;
          const startedSelection = state['startedSelection'] as Record<string, unknown>;
          connection['providerId'] = 'localai';
          connection['displayName'] = 'LocalAI loopback';
          executionConnection['providerId'] = 'localai';
          executionConnection['displayName'] = 'LocalAI loopback';
          model['providerId'] = 'localai';
          profile['id'] = 'localai';
          profile['displayName'] = 'LocalAI';
          profile['sourceReference'] = 'https://localai.io/';
          Reflect.deleteProperty(profile, 'nativeModelLifecycle');
          selection['requestedProvider'] = 'localai';
          startedSelection['requestedProvider'] = 'localai';
        },
      ],
      [
        'profile ID lookalike',
        (state) => void ((state['profile'] as Record<string, unknown>)['id'] = 'ollamI'),
      ],
      [
        'required account ID empty',
        (state) => {
          (state['profile'] as Record<string, unknown>)['requiredCredentialFields'] = [
            'account_id',
          ];
          editCredential(state, (credential) => void (credential['accountId'] = ''));
        },
      ],
      [
        'verification expiry missing',
        (state) =>
          void Reflect.deleteProperty(
            (state['connection'] as Record<string, unknown>)['verification'] as Record<
              string,
              unknown
            >,
            'expiresAt',
          ),
      ],
      [
        'secret reference missing',
        (state) =>
          void ((state['connection'] as Record<string, unknown>)['secretReference'] = null),
      ],
      [
        'connection ID drift',
        (state) =>
          void ((state['connection'] as Record<string, unknown>)['id'] = 'profile:ollama-other'),
      ],
      [
        'persisted connection selection drift',
        (state) =>
          void ((state['selection'] as Record<string, unknown>)['connectionId'] =
            'profile:ollama-other'),
      ],
      [
        'persisted provider selection drift',
        (state) =>
          void ((state['selection'] as Record<string, unknown>)['requestedProvider'] = 'ollamI'),
      ],
      [
        'persisted model selection drift',
        (state) =>
          void ((state['selection'] as Record<string, unknown>)['requestedModel'] = 'vision-other'),
      ],
      [
        'started model selection drift',
        (state) =>
          void ((state['startedSelection'] as Record<string, unknown>)['requestedModel'] =
            'vision-other'),
      ],
      ['runtime registry mismatch', (state) => void (state['registryMismatch'] = true)],
      ['model missing', (state) => void (state['modelMissing'] = true)],
      [
        'model connection drift',
        (state) =>
          void ((state['model'] as Record<string, unknown>)['connectionId'] =
            'profile:ollama-other'),
      ],
      [
        'model provider drift',
        (state) => void ((state['model'] as Record<string, unknown>)['providerId'] = 'ollamI'),
      ],
      [
        'model identity drift',
        (state) => void ((state['model'] as Record<string, unknown>)['modelId'] = 'vision-other'),
      ],
      ['capability missing', (state) => void (state['capabilityMissing'] = true)],
      ['capability probe exception', (state) => void (state['capabilityProbeThrows'] = true)],
      [
        'internal managed-local connection',
        (state) => {
          const connection = state['connection'] as Record<string, unknown>;
          Object.assign(connection, {
            id: 'managed-local:runtime',
            providerId: 'sprint-managed-local',
            runtimeKind: 'openai_compatible',
            secretReference: null,
          });
        },
      ],
    ];
    const allCases: ReadonlyArray<readonly [string, (state: Record<string, unknown>) => void]> = [
      ...cases,
      ...acceptanceCases.map(([name, mutate]) => [`acceptance ${name}`, mutate] as const),
    ];

    for (const [caseIndex, [name, mutate]] of allCases.entries()) {
      const taskId = `task-tool-image-drift-${caseIndex}`;
      const turnId = `turn-tool-image-drift-${caseIndex}`;
      const userMessageId = `message-tool-image-drift-${caseIndex}`;
      const modelId = 'qwen3-vl:4b-instruct-q4_K_M';
      const mutatesBeforeBrokerAcceptance =
        name === 'lexical execution connection' || name.startsWith('acceptance ');
      const acceptsCoherentLocalProfile =
        name === 'acceptance coherent non-Ollama trusted-local profile';
      const mutatesDuringDns = name.startsWith('dns wait ');
      const mutatesDuringFinalCapability = name.startsWith('final capability wait ');
      const baseUrl = mutatesDuringDns ? 'http://localhost:11434/v1' : 'http://127.0.0.1:11434/v1';
      const stateRef: { current: Record<string, unknown> | undefined } = { current: undefined };
      let dnsLookupCount = 0;
      const endpointPolicy = new ProviderEndpointPolicy(async () => {
        dnsLookupCount += 1;
        if (mutatesDuringDns && dnsLookupCount === 2) mutate(stateRef.current!);
        return [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 },
        ];
      });
      const endpointDigest = endpointPolicy.digestForBaseUrl(baseUrl);
      const connection = {
        id: `profile:ollama-drift-${caseIndex}`,
        providerId: 'ollama',
        runtimeKind: 'openai_compatible',
        displayName: 'Ollama',
        enabled: true,
        secretReference: 'provider-secret:00000000-0000-4000-8000-000000000021',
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
      const acceptedConnectionId = connection.id;
      const executionConnection = structuredClone(connection);
      const selection = {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: modelId,
      };
      const startedSelection = structuredClone(selection);
      const profile = {
        id: 'ollama',
        displayName: 'Ollama',
        baseUrl,
        baseUrlConfigurable: true,
        computeLocation: 'local',
        nativeModelLifecycle: 'ollama',
        protocol: 'chat_completions',
        modelsPath: '/models',
        curatedModels: [],
        verificationModel: null,
        authentication: { headerName: 'Authorization', scheme: 'Bearer' },
        requiredCredentialFields: [],
        errorOverrides: [],
        sourceReference: 'https://ollama.com/',
        reviewedAt: new Date(0).toISOString(),
      };
      const secrets = new Map([
        [
          connection.secretReference,
          JSON.stringify({ baseUrl, endpointDigest, localConsentDigest: endpointDigest }),
        ],
      ]);
      const model = {
        connectionId: connection.id,
        providerId: connection.providerId,
        modelId,
        toolCalling: { value: true },
      };
      let modelFindCalls = 0;
      const modelCatalog = {
        revision: 7,
        find: vi.fn(() => {
          modelFindCalls += 1;
          return stateRef.current?.['modelMissing'] === true && modelFindCalls > 1
            ? undefined
            : model;
        }),
      };
      const capability = {
        value: true as boolean | null,
        revision: 'vision-stable',
        capturedAtMs: Date.now(),
      };
      const source = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r: 90, g: 100, b: 110 },
        },
      })
        .png()
        .toBuffer();
      const canonical = await canonicalizeProviderToolImage(source);
      const toolResult = {
        path: 'fixture.png',
        mimeType: canonical.mimeType,
        byteLength: canonical.bytes.byteLength,
        sha256: canonical.sha256,
        dataUrl: `data:${canonical.mimeType};base64,${canonical.bytes.toString('base64')}`,
      };
      let executeOrdinal = 0;
      const execute = vi.fn(() => {
        executeOrdinal += 1;
        return (async function* () {
          if (executeOrdinal === 1) {
            yield {
              type: 'tool_call' as const,
              callId: 'call-image-drift',
              name: 'view_image',
              input: { path: 'fixture.png' },
            };
            yield { type: 'completed' as const, stopReason: 'tool_calls' };
            return;
          }
          yield { type: 'output_delta' as const, text: 'unexpected image dispatch' };
          yield { type: 'completed' as const, stopReason: 'stop' };
        })();
      });
      const state: Record<string, unknown> = {
        capability,
        connection,
        executionConnection,
        model,
        modelCatalog,
        profile,
        secrets,
        selection,
        startedSelection,
      };
      stateRef.current = state;
      if (mutatesBeforeBrokerAcceptance) mutate(state);
      const lease = {
        prepare: vi.fn(async () => {
          if (!mutatesBeforeBrokerAcceptance && !mutatesDuringDns && !mutatesDuringFinalCapability)
            mutate(state);
        }),
        release: vi.fn().mockResolvedValue(undefined),
      };
      let capabilityCaptureCount = 0;
      const runtime = {
        execute,
        cancel: vi.fn().mockResolvedValue(undefined),
        acquireModelLease: vi.fn().mockResolvedValue(lease),
        captureImageInputCapability: vi.fn(async () => {
          capabilityCaptureCount += 1;
          if (mutatesDuringFinalCapability && capabilityCaptureCount === 3) mutate(state);
          if (state['capabilityProbeThrows'] === true)
            throw new Error('PROBE_EXCEPTION_SECRET data:image/png;base64,PRIVATE');
          if (state['capabilityMissing'] === true) return undefined;
          return { ...capability };
        }),
      };
      let verificationCalls = 0;
      const requireVerifiedForExecution = vi.fn(async () => {
        verificationCalls += 1;
        return verificationCalls === 1 ? executionConnection : connection;
      });
      const observed: TurnProgress[] = [];
      const brokerDispatch = vi.fn(
        async (request: ToolDispatchRequest, consume: (value: unknown) => Promise<unknown>) => {
          for (const state of ['requested', 'starting', 'running', 'finished'] as const)
            request.onProgress?.(state, 'fileRead');
          return consume(toolResult);
        },
      );
      const evaluate = vi.fn((_input: Record<string, unknown>) => ({
        decision: 'allow',
        reason: 'test_allow',
        policyEpoch: 1,
        evaluationTrace: ['test-allow'],
        permit: { id: 'test-permit' },
      }));
      const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
      const finishAndAdvance = vi.fn();
      const completeProviderTeamTurn = vi.fn();
      const genericRecord = vi.fn();
      const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(fakeRouter, {
        canceledRuntimeTurns: new Set<string>(),
        turnRuntimes: new Map([[turnId, 'provider']]),
        providerAbortByTurn: new Map(),
        providerExecutionIdByTurn: new Map(),
        turnMessageIds: new Map(),
        managedWorkerTurn: new Map(),
        providerVerification: { requireVerifiedForExecution },
        providerRegistry: {
          resolve: vi.fn((candidate: unknown) =>
            candidate !== executionConnection && state['registryMismatch'] === true
              ? { execute: vi.fn(), cancel: vi.fn() }
              : runtime,
          ),
        },
        window: {
          isDestroyed: () => false,
          webContents: { isDestroyed: () => false, send: vi.fn() },
        },
        compatibleRuntime: runtime,
        providerProfiles: { get: () => profile },
        providerSecrets: { get: (reference: string) => secrets.get(reference) },
        providerEndpointPolicy: endpointPolicy,
        modelCatalog,
        permissionBroker: {
          evaluate,
          revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
        },
        persistence: {
          getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
          getProviderConnection: () => connection,
          getTaskModelSelection: () => selection,
          getImageAttachmentAcceptanceSelection: () => ({
            taskId,
            runtimeKind: 'provider',
            model: selection.requestedModel,
            modelSelection: selection,
          }),
          getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
          getActiveTurnId: () => turnId,
          changeStage: vi.fn(() => ({ type: 'stage.changed' })),
          recordTurnProgress: (_task: string, _turn: string, progress: TurnProgress) => {
            observed.push(progress);
            return null;
          },
          appendDelta,
        },
        mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
        publish: vi.fn(),
        finishAndAdvance,
        ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
        prepareContext: vi.fn(() => ({
          fragments: [
            {
              id: 'current',
              taskId,
              source: 'history',
              trust: 'user',
              tokenEstimate: 1,
              content: 'describe the workspace image',
              createdAt: new Date(0).toISOString(),
              messageId: userMessageId,
            },
          ],
          projectItems: [],
          projectSnapshotDigest: null,
        })),
        prepareProviderTurnImageAttachments: vi.fn(() => undefined),
        providerEgressTrustForConnection: (candidate: { secretReference: string | null }) =>
          candidate.secretReference === 'provider-secret:00000000-0000-4000-8000-000000000023'
            ? 'trusted-remote'
            : 'trusted-local',
        managedCodingHarness: {
          broker: { dispatch: brokerDispatch },
          startTurn: vi.fn(() => ({
            digest: 'a'.repeat(64),
            providerId: 'ollama',
            entries: [
              {
                providerName: 'view_image',
                inputSchema: {
                  type: 'object',
                  properties: { path: { type: 'string' } },
                  required: ['path'],
                  additionalProperties: false,
                },
              },
            ],
          })),
          finishTurn: vi.fn(),
        },
        cliTeamWorkerRuntime: { recordManagedToolResult: genericRecord },
        teamCoordinator: { hasUnfinishedTeamWork: () => false },
        applyProviderTurnEvent: vi.fn(),
        completeProviderTeamTurn,
        cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
      });
      const started = {
        turnId,
        text: 'describe the workspace image',
        skills: [],
        event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
        modelSelection: structuredClone(startedSelection),
        workspaceSet: providerTestWorkspace('root-a'),
      };
      const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
        this: typeof fakeRouter,
        started: unknown,
        connectionId: string,
        teamTurn: boolean,
        autoSkills: readonly unknown[],
      ) => Promise<void>;

      const errorLog = mutatesBeforeBrokerAcceptance
        ? vi.spyOn(secureLogger, 'error').mockImplementation(() => undefined)
        : null;
      const warnLog = mutatesBeforeBrokerAcceptance
        ? vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined)
        : null;

      await startProviderTurn.call(fakeRouter, started, acceptedConnectionId, false, []);

      expect(execute, name).toHaveBeenCalledTimes(mutatesBeforeBrokerAcceptance ? 2 : 1);
      expect(brokerDispatch, name).toHaveBeenCalledTimes(
        acceptsCoherentLocalProfile ? 1 : mutatesBeforeBrokerAcceptance ? 0 : 1,
      );
      expect(
        evaluate.mock.calls.some(
          ([input]) =>
            Number(
              (input as { request: { resource: Record<string, unknown> } }).request.resource[
                'attachmentByteCount'
              ],
            ) > 0,
        ),
        name,
      ).toBe(acceptsCoherentLocalProfile);
      if (acceptsCoherentLocalProfile)
        expect(JSON.stringify(execute.mock.calls), name).toContain(
          canonical.bytes.toString('base64'),
        );
      else
        expect(JSON.stringify(execute.mock.calls), name).not.toContain(
          canonical.bytes.toString('base64'),
        );
      expect(JSON.stringify(appendDelta.mock.calls), name).not.toContain('data:image/');
      if (mutatesDuringDns) {
        expect(dnsLookupCount, name).toBe(2);
        expect(capabilityCaptureCount, name).toBe(name === 'dns wait connection' ? 2 : 3);
      }
      if (mutatesDuringFinalCapability) expect(capabilityCaptureCount, name).toBe(3);
      if (acceptsCoherentLocalProfile) {
        const secondRequest = (execute.mock.calls as unknown[][])[1]?.[1] as {
          messages: Array<{ role: string; content: string; inlineImages?: unknown[] }>;
        };
        expect(secondRequest.messages).toContainEqual(
          expect.objectContaining({ role: 'user', inlineImages: [expect.any(Object)] }),
        );
        expect(genericRecord, name).not.toHaveBeenCalled();
        expect(errorLog?.mock.calls ?? [], name).toEqual([]);
        expect(warnLog?.mock.calls ?? [], name).toEqual([]);
        expect(completeProviderTeamTurn, name).toHaveBeenCalledOnce();
      } else if (mutatesBeforeBrokerAcceptance) {
        const secondRequest = (execute.mock.calls as unknown[][])[1]?.[1] as {
          messages: Array<{
            role: string;
            content: string;
            toolCallId?: string;
            toolName?: string;
          }>;
        };
        expect(secondRequest.messages).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            toolCallId: 'call-image-drift',
            toolName: 'view_image',
            content: expect.stringContaining('VIEW_IMAGE_NOT_PERMITTED'),
          }),
        );
        const fixedFailure = secondRequest.messages.find(
          (message) => message.toolCallId === 'call-image-drift',
        );
        expect(JSON.parse(fixedFailure!.content), name).toEqual({
          ok: false,
          error: {
            code: 'VIEW_IMAGE_NOT_PERMITTED',
            message:
              'この接続では、AI に画像を渡せません。見た目は、画像の大きさや色を調べるコマンドで確かめるか、利用者に見てもらってください。',
          },
        });
        expect(JSON.stringify(secondRequest), name).not.toMatch(
          /data:image\/|127\.0\.0\.1|localhost|vision\.example|192\.168\.1\.2/u,
        );
        expect(genericRecord, name).not.toHaveBeenCalled();
        expect(errorLog?.mock.calls ?? [], name).toEqual([]);
        expect(warnLog?.mock.calls ?? [], name).toEqual([]);
        expect(
          JSON.stringify([
            execute.mock.calls,
            appendDelta.mock.calls,
            evaluate.mock.calls,
            errorLog?.mock.calls,
            warnLog?.mock.calls,
          ]),
          name,
        ).not.toMatch(/PROBE_EXCEPTION_SECRET|data:image\//u);
        expect(completeProviderTeamTurn, name).toHaveBeenCalledOnce();
      } else {
        expect(observed.at(-2), name).toMatchObject({
          phase: 'operation',
          kind: 'read',
          state: 'running',
        });
        expect(observed.at(-1), name).toEqual({ round: 1, phase: 'idle' });
        expect(appendDelta, name).toHaveBeenCalledWith(
          taskId,
          turnId,
          expect.any(String),
          [
            'このターンで実行した操作（1件）は終了しましたが、結果を受けたAIの回答は完了していません。',
            '画像入力の準備状況が変わったため、Providerへ画像を送信しませんでした。もう一度添付してください。',
            '終了した操作の結果は上の操作カードで確認できます。続きを頼むときは、同じ操作をやり直す必要があるかを確かめてから依頼してください。',
          ].join('\n\n'),
        );
        expect(finishAndAdvance, name).toHaveBeenCalledWith(taskId, turnId, 'failed');
        expect(completeProviderTeamTurn, name).not.toHaveBeenCalled();
      }
      if (name === 'connection secret reference') {
        expect(secrets.has('provider-secret:00000000-0000-4000-8000-000000000021')).toBe(true);
        expect(
          JSON.parse(secrets.get('provider-secret:00000000-0000-4000-8000-000000000021')!),
        ).toEqual({ baseUrl, endpointDigest, localConsentDigest: endpointDigest });
        expect(
          JSON.parse(secrets.get('provider-secret:00000000-0000-4000-8000-000000000022')!),
        ).not.toEqual({ baseUrl, endpointDigest, localConsentDigest: endpointDigest });
      }
      errorLog?.mockRestore();
      warnLog?.mockRestore();
    }
  });

  it('replaces an unknown Provider stream throw with a fixed safe cause', async () => {
    async function* unsafeStream(seed: readonly never[] = []): AsyncIterable<never> {
      yield* seed;
      throw new Error('raw token /Users/private endpoint=https://secret.example');
    }
    let captured: unknown;
    try {
      for await (const _event of providerEventsWithSafeFailure(unsafeStream(), 'not_required')) {
        // The source never yields.
      }
    } catch (error) {
      captured = error;
    }
    expect(captured).toMatchObject({
      name: 'ProviderTurnFailureError',
      cause: {
        failureStage: 'stream_error',
        category: 'internal',
        retryable: false,
      },
    });
    expect(JSON.stringify(captured)).not.toContain('/Users/private');
    expect(JSON.stringify(captured)).not.toContain('secret.example');
  });

  it('persists an owned Provider failure best-effort and excludes canceled Turns', async () => {
    const recordRuntimeFailureDiagnostic = vi.fn(
      (_taskId: string, _turnId: string, diagnostic: { diagnosticId: string }) => ({
        ...diagnostic,
        taskId: 'task-provider-failure',
        turnId: 'turn-provider-failure',
      }),
    );
    const finishAndAdvance = vi.fn();
    const fakeRouter = {
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([['turn-provider-failure', 'provider']]),
      persistence: {
        getActiveTurnId: () => 'turn-provider-failure',
        recordRuntimeFailureDiagnostic,
        appendDelta: vi.fn(),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      finishAndAdvance,
    };
    const finishProviderFailureWithDiagnostic = Reflect.get(
      IpcRouter.prototype,
      'finishProviderFailureWithDiagnostic',
    ) as (this: typeof fakeRouter, input: Record<string, unknown>) => Promise<void>;
    const input = {
      taskId: 'task-provider-failure',
      turnId: 'turn-provider-failure',
      messageId: 'message-provider-failure',
      synthesizing: false,
      startedAtMs: Date.now() - 10,
      provider: { providerId: 'ollama', profileId: 'ollama' },
      cause: {
        failureStage: 'network',
        category: 'network',
        retryable: true,
        providerCode: null,
        modelPreparation: 'completed',
      },
    };

    await finishProviderFailureWithDiagnostic.call(fakeRouter, input);
    expect(recordRuntimeFailureDiagnostic).toHaveBeenCalledTimes(1);
    expect(recordRuntimeFailureDiagnostic.mock.calls[0]?.[2]).toMatchObject({
      runtimeKind: 'provider',
      failureStage: 'network',
      providerId: 'ollama',
    });
    expect(finishAndAdvance).toHaveBeenCalledWith(
      'task-provider-failure',
      'turn-provider-failure',
      'failed',
      undefined,
      'api_network',
    );

    recordRuntimeFailureDiagnostic.mockClear();
    finishAndAdvance.mockClear();
    fakeRouter.canceledRuntimeTurns.add('turn-provider-failure');
    await finishProviderFailureWithDiagnostic.call(fakeRouter, input);
    expect(recordRuntimeFailureDiagnostic).not.toHaveBeenCalled();
    expect(finishAndAdvance).not.toHaveBeenCalled();

    fakeRouter.canceledRuntimeTurns.clear();
    recordRuntimeFailureDiagnostic.mockImplementationOnce(() => {
      throw new Error('sqlite unavailable');
    });
    await finishProviderFailureWithDiagnostic.call(fakeRouter, input);
    expect(finishAndAdvance).toHaveBeenCalledWith(
      'task-provider-failure',
      'turn-provider-failure',
      'failed',
      undefined,
      'api_network',
    );
  });

  it('derives Leader MCP Team capability only from the sealed Team Turn contract', () => {
    expect(leaderMcpCapabilities(true)).toEqual({ role: 'leader', allowTeamTools: true });
    expect(leaderMcpCapabilities(false)).toEqual({ role: 'leader', allowTeamTools: false });
    // The managed catalog follows the same contract, and needs a way to reach the Team tools.
    expect(leaderTurnTeamTools(true, true)).toBe(true);
    expect(leaderTurnTeamTools(true, false)).toBe(false);
    expect(leaderTurnTeamTools(false, true)).toBe(false);
    expect(leaderTurnTeamTools(false, false)).toBe(false);
  });

  it('does not mislabel an external Provider model error as a Codex CLI error', () => {
    expect(invalidModelUserMessage('provider')).toBe(
      '選択したモデルは現在のProvider Connectionで利用できません。',
    );
    expect(invalidModelUserMessage('provider')).not.toContain('Codex CLI');
  });

  it('blocks only Team Leader completion while Team work remains unfinished', () => {
    expect(shouldBlockProviderLeaderCompletion(true, true)).toBe(true);
    expect(shouldBlockProviderLeaderCompletion(true, false)).toBe(false);
    expect(shouldBlockProviderLeaderCompletion(false, true)).toBe(false);
  });

  it('fails closed when an explicit Team turn completes without creating a Worker', () => {
    expect(shouldFailRequiredTeamTurn(true, 0)).toBe(true);
    expect(shouldFailRequiredTeamTurn(true, 1)).toBe(false);
    expect(shouldFailRequiredTeamTurn(false, 0)).toBe(false);
  });

  it('counts a Worker the user dismissed mid-Turn as proof this Turn hired one (issue #543)', () => {
    const leaderTurnCreatedAt = '2026-01-01T00:00:10.000Z';
    const workersOnly = (
      workers: { id: string; kind: string; state: string; createdAt: string }[],
    ) => ({ workers, executions: [] });

    // AC1: the Turn's only Worker was hired during this Turn, then the user dismissed it
    // (state -> 'stopped') before the Leader finished. It still counts.
    expect(
      countRequiredTeamWorkers(
        workersOnly([
          {
            id: 'worker-1',
            kind: 'worker',
            state: 'stopped',
            createdAt: '2026-01-01T00:00:20.000Z',
          },
        ]),
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);

    // AC2: no Worker was ever hired for this Turn -> still 0, still fails closed.
    expect(countRequiredTeamWorkers(workersOnly([]), [], leaderTurnCreatedAt)).toBe(0);
    expect(countRequiredTeamWorkers(null, [], leaderTurnCreatedAt)).toBe(0);

    // AC3: a Worker hired and stopped in an *earlier* Turn (createdAt before this Turn even
    // started) must not carry a later required Turn that hired nobody of its own.
    expect(
      countRequiredTeamWorkers(
        workersOnly([
          {
            id: 'worker-1',
            kind: 'worker',
            state: 'stopped',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ]),
        [{ agentId: 'worker-1', stoppedAt: '2026-01-01T00:00:05.000Z' }],
        leaderTurnCreatedAt,
      ),
    ).toBe(0);

    // A live (non-stopped) Worker from an earlier Turn still counts, as before #543.
    expect(
      countRequiredTeamWorkers(
        workersOnly([
          { id: 'worker-1', kind: 'worker', state: 'ready', createdAt: '2026-01-01T00:00:00.000Z' },
        ]),
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);

    // Non-worker kinds (e.g. the Leader itself) are never counted.
    expect(
      countRequiredTeamWorkers(
        workersOnly([
          { id: 'leader-1', kind: 'leader', state: 'ready', createdAt: '2026-01-01T00:00:20.000Z' },
        ]),
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(0);
  });

  it('counts an earlier Turn Worker assigned or stopped during this Turn (issue #586)', () => {
    const leaderTurnCreatedAt = '2026-01-01T00:00:10.000Z';
    // Hired in the previous Turn and dismissed by the user since.
    const earlierWorker = {
      id: 'worker-1',
      kind: 'worker',
      state: 'stopped',
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    // This Turn assigned the earlier Turn's only Worker, and the user dismissed it while it ran:
    // the execution it was assigned in this Turn is the proof (its `worker_stopped` is left out
    // here so the assignment alone is shown to count).
    expect(
      countRequiredTeamWorkers(
        {
          workers: [earlierWorker],
          executions: [{ assigneeAgentId: 'worker-1', assignedAt: '2026-01-01T00:00:20.000Z' }],
        },
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);

    // Dismissed during this Turn without being assigned in it: it was a live Worker, which counts,
    // when this Turn started, and dismissing it mid-Turn does not take that away.
    expect(
      countRequiredTeamWorkers(
        { workers: [earlierWorker], executions: [] },
        [{ agentId: 'worker-1', stoppedAt: '2026-01-01T00:00:30.000Z' }],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);

    // #197 is kept: hired, assigned and stopped only before this Turn -> this Turn hired and
    // assigned no one, and nothing was stopped in it.
    expect(
      countRequiredTeamWorkers(
        {
          workers: [earlierWorker],
          executions: [{ assigneeAgentId: 'worker-1', assignedAt: '2026-01-01T00:00:03.000Z' }],
        },
        [{ agentId: 'worker-1', stoppedAt: '2026-01-01T00:00:05.000Z' }],
        leaderTurnCreatedAt,
      ),
    ).toBe(0);

    // An earlier Turn Worker simply left in the Team (no assignment or stop in this Turn) is
    // counted exactly as before: live counts, stopped does not.
    expect(
      countRequiredTeamWorkers(
        { workers: [{ ...earlierWorker, state: 'ready' }], executions: [] },
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);
    expect(
      countRequiredTeamWorkers(
        { workers: [earlierWorker], executions: [] },
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(0);

    // Another Agent's assignment or stop in this Turn is not proof for this stopped Worker, and a
    // Leader is never counted even when it was assigned or stopped in this Turn.
    expect(
      countRequiredTeamWorkers(
        {
          workers: [
            earlierWorker,
            {
              id: 'leader-1',
              kind: 'leader',
              state: 'stopped',
              createdAt: earlierWorker.createdAt,
            },
          ],
          executions: [
            { assigneeAgentId: 'worker-2', assignedAt: '2026-01-01T00:00:20.000Z' },
            { assigneeAgentId: 'leader-1', assignedAt: '2026-01-01T00:00:20.000Z' },
          ],
        },
        [
          { agentId: 'worker-2', stoppedAt: '2026-01-01T00:00:30.000Z' },
          { agentId: 'leader-1', stoppedAt: '2026-01-01T00:00:30.000Z' },
        ],
        leaderTurnCreatedAt,
      ),
    ).toBe(0);

    // A record stamped exactly at the Turn's creation belongs to this Turn, as for hires (#543).
    expect(
      countRequiredTeamWorkers(
        {
          workers: [earlierWorker],
          executions: [{ assigneeAgentId: 'worker-1', assignedAt: leaderTurnCreatedAt }],
        },
        [],
        leaderTurnCreatedAt,
      ),
    ).toBe(1);
  });

  it('classifies missing required Workers as a policy failure, not a runtime protocol error', () => {
    expect(requiredTeamWorkerFailure(false, 0)).toBeNull();
    expect(requiredTeamWorkerFailure(true, 1)).toBeNull();
    expect(requiredTeamWorkerFailure(true, 0)).toEqual({
      code: 'RUNTIME_FAILED',
      userMessage:
        'Team MCP Workerが1名も作成されませんでした。外部のsubagent機能へfallbackせず終了します。',
      retryable: true,
    });
    // Hiring was refused for the Workspace (issue #1241): that reason, not the generic one.
    const reason = teamWorkspaceRepositoryMessage('workspace_not_git');
    expect(requiredTeamWorkerFailure(true, 0, reason)).toEqual({
      code: 'RUNTIME_FAILED',
      userMessage: reason,
      retryable: false,
    });
    expect(requiredTeamWorkerFailure(true, 1, reason)).toBeNull();
  });

  it('settles Provider completion through its real terminal adapter', async () => {
    const finishAndAdvance = vi.fn();
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const publish = vi.fn();
    const fakeRouter = {
      teamCoordinator: {
        get: () => ({ workers: [], executions: [] }),
        listWorkerStops: () => [],
        workspaceRefusalSince: () => null,
      },
      persistence: {
        recordTurnProviderUsage: vi.fn(),
        appendDelta,
        getTurnCreatedAt: vi.fn(() => '2024-01-01T00:00:00.000Z'),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      turnRuntimes: new Map([['turn-191', 'provider']]),
      finishAndAdvance,
      publish,
    };
    const completeProviderTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeProviderTeamTurn',
    ) as (
      this: typeof fakeRouter,
      taskId: string,
      turnId: string,
      input: string,
      messageId: string,
      synthesizing: boolean,
      usage: undefined,
    ) => Promise<'completed' | 'failed'>;

    const diagnosticInput =
      'そもそもなぜsprint-coder-teamが使えないのか調査して。ログファイルを見て';
    await expect(
      completeProviderTeamTurn.call(
        fakeRouter,
        'task-191',
        'turn-191',
        diagnosticInput,
        'message-191',
        true,
        undefined,
      ),
    ).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task-191', 'turn-191', 'completed');
    expect(appendDelta).not.toHaveBeenCalled();

    finishAndAdvance.mockClear();
    await expect(
      completeProviderTeamTurn.call(
        fakeRouter,
        'task-191',
        'turn-191',
        'Teamで原因を調査して',
        'message-191',
        true,
        undefined,
      ),
    ).resolves.toBe('failed');
    expect(appendDelta).toHaveBeenCalledWith(
      'task-191',
      'turn-191',
      'message-191',
      expect.stringContaining('Team MCP Workerが1名も作成されませんでした'),
    );
    expect(publish).toHaveBeenCalled();
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task-191', 'turn-191', 'failed');
  });

  it('does not fail a Provider Team Turn whose only Worker the user dismissed mid-Turn (issue #543)', async () => {
    const finishAndAdvance = vi.fn();
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const publish = vi.fn();
    const fakeRouter = {
      teamCoordinator: {
        get: () => ({
          workers: [
            {
              id: 'worker-543',
              kind: 'worker',
              state: 'stopped',
              createdAt: '2026-01-01T00:00:20.000Z',
            },
          ],
          executions: [],
        }),
        listWorkerStops: () => [],
        workspaceRefusalSince: () => null,
      },
      persistence: {
        recordTurnProviderUsage: vi.fn(),
        appendDelta,
        getTurnCreatedAt: vi.fn(() => '2026-01-01T00:00:10.000Z'),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      turnRuntimes: new Map([['turn-543', 'provider']]),
      finishAndAdvance,
      publish,
    };
    const completeProviderTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeProviderTeamTurn',
    ) as (
      this: typeof fakeRouter,
      taskId: string,
      turnId: string,
      input: string,
      messageId: string,
      synthesizing: boolean,
      usage: undefined,
    ) => Promise<'completed' | 'failed'>;

    await expect(
      completeProviderTeamTurn.call(
        fakeRouter,
        'task-543',
        'turn-543',
        'Teamで原因を調査して',
        'message-543',
        true,
        undefined,
      ),
    ).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task-543', 'turn-543', 'completed');
    expect(appendDelta).not.toHaveBeenCalled();
  });

  it('does not fail a Provider Team Turn that assigned an earlier Turn Worker the user then dismissed (issue #586)', async () => {
    const finishAndAdvance = vi.fn();
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const publish = vi.fn();
    // The only Worker was hired in the previous Turn, then assigned in this one (created at
    // 00:00:10) and dismissed while it ran.
    let executions = [{ assigneeAgentId: 'worker-586', assignedAt: '2026-01-01T00:00:20.000Z' }];
    let workerStops = [{ agentId: 'worker-586', stoppedAt: '2026-01-01T00:00:30.000Z' }];
    const listWorkerStops = vi.fn(() => workerStops);
    const fakeRouter = {
      teamCoordinator: {
        get: () => ({
          workers: [
            {
              id: 'worker-586',
              kind: 'worker',
              state: 'stopped',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          executions,
        }),
        listWorkerStops,
        workspaceRefusalSince: () => null,
      },
      persistence: {
        recordTurnProviderUsage: vi.fn(),
        appendDelta,
        getTurnCreatedAt: vi.fn(() => '2026-01-01T00:00:10.000Z'),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      turnRuntimes: new Map([['turn-586', 'provider']]),
      finishAndAdvance,
      publish,
    };
    const completeProviderTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeProviderTeamTurn',
    ) as (
      this: typeof fakeRouter,
      taskId: string,
      turnId: string,
      input: string,
      messageId: string,
      synthesizing: boolean,
      usage: undefined,
    ) => Promise<'completed' | 'failed'>;
    const complete = () =>
      completeProviderTeamTurn.call(
        fakeRouter,
        'task-586',
        'turn-586',
        'Teamで続きを進めてください',
        'message-586',
        true,
        undefined,
      );

    await expect(complete()).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task-586', 'turn-586', 'completed');
    expect(appendDelta).not.toHaveBeenCalled();
    expect(listWorkerStops).toHaveBeenCalledWith('task-586');
    expect(fakeRouter.persistence.getTurnCreatedAt).toHaveBeenCalledWith('task-586', 'turn-586');

    // #197 is kept: the same Worker assigned and stopped only in the previous Turn, and nobody
    // hired or assigned in this one, still fails the required Turn closed.
    finishAndAdvance.mockClear();
    executions = [{ assigneeAgentId: 'worker-586', assignedAt: '2026-01-01T00:00:03.000Z' }];
    workerStops = [{ agentId: 'worker-586', stoppedAt: '2026-01-01T00:00:05.000Z' }];
    await expect(complete()).resolves.toBe('failed');
    expect(appendDelta).toHaveBeenCalledWith(
      'task-586',
      'turn-586',
      'message-586',
      expect.stringContaining('Team MCP Workerが1名も作成されませんでした'),
    );
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task-586', 'turn-586', 'failed');
  });

  it('isolates only a failed progress post while keeping the other port and data errors live', () => {
    const taskId = 'task-progress',
      turnId = 'turn-progress';
    const broken = vi.fn(() => {
      throw new Error('port unavailable');
    });
    const delivered = vi.fn();
    const router = {
      recordTurnDiagnosticEvent: vi.fn(),
      ports: new Set([
        { taskId, port: { postMessage: broken } },
        { taskId, port: { postMessage: delivered } },
      ]),
    };
    const publish = Reflect.get(IpcRouter.prototype, 'publish') as (event: TurnEvent) => void;
    const event = {
      type: 'turn.progress',
      taskId,
      turnId,
      seq: 1,
      progress: { round: 1, phase: 'waiting' },
    } as const;
    publish.call(router, event);
    expect(delivered).toHaveBeenCalledExactlyOnceWith(event);
    expect(() =>
      publish.call(router, {
        type: 'message.delta',
        taskId,
        turnId,
        seq: 2,
        messageId: 'answer',
        delta: 'done',
      }),
    ).toThrow('port unavailable');
    expect(broken).toHaveBeenCalledTimes(2);
  });

  it('binds Provider progress to the current dispatch and never publishes external call IDs or treats shell entry as launch', async () => {
    const taskId = 'task-provider',
      turnId = 'turn-provider';
    const commandId = '4d202f2d-fc19-4532-9e6c-1b8242b2d72f';
    const emitted: TurnProgress[] = [];
    let allow!: () => void, finish!: () => void;
    const authorization = new Promise<void>((resolve) => {
      allow = resolve;
    });
    const reading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const registry = new ToolRegistry();
    registry.register(READ_FILE_TOOL);
    const broker = new ToolBroker(
      registry,
      () => 3,
      async () => {
        await authorization;
        return { decision: 'allow', reason: 'fixture' };
      },
    );
    const execute = vi.fn(async () => {
      await reading;
      return {};
    });
    broker.registerImplementation({
      toolId: READ_FILE_TOOL.toolId,
      implementationKind: 'built-in',
      execute,
    });
    broker.startTurn({ taskId, turnId, workspaceId: 'workspace', policyEpoch: 3 }, 'mock');
    const router = {
      turnRuntimes: new Map([[turnId, 'provider']]),
      managedWorkerTurn: new Map(),
      managedCodingHarness: { broker },
      managedBrokerCall: Reflect.get(IpcRouter.prototype, 'managedBrokerCall'),
      persistence: {
        readTurnWorkspaceSetForTask: () => null,
        recordTurnProgress: (task: string, turn: string, progress: TurnProgress) => ({
          type: 'turn.progress',
          taskId: task,
          turnId: turn,
          progress,
          seq: emitted.length + 1,
        }),
        preparedCommandId: vi.fn(() => commandId),
      },
      publish: (event: TurnEvent) => {
        expect(event).toMatchObject({ taskId, turnId, type: 'turn.progress' });
        if (event.type === 'turn.progress') emitted.push(event.progress);
      },
    };
    const begin = Reflect.get(IpcRouter.prototype, 'beginProviderRoundProgress') as (
      this: typeof router,
      taskId: string,
      turnId: string,
      round: number,
      current: () => boolean,
    ) => {
      body(): void;
      operation(id: string): NonNullable<ToolDispatchRequest['onProgress']>;
    };
    let sequence = 1;
    const first = begin.call(router, taskId, turnId, 1, () => sequence === 1);
    expect(emitted).toEqual([{ round: 1, phase: 'waiting' }]);
    first.body();
    const read = first.operation('provider-private');
    const dispatch = Reflect.get(IpcRouter.prototype, 'dispatchManagedRuntimeTool') as (
      this: typeof router,
      task: string,
      turn: string,
      request: { callId: string; toolName: string; arguments: unknown },
      signal: AbortSignal,
      bridge: undefined,
      publish: undefined,
      picture: undefined,
      onProgress: typeof read,
    ) => Promise<unknown>;
    const result = dispatch.call(
      router,
      taskId,
      turnId,
      {
        callId: 'provider-private',
        toolName: 'read_file',
        arguments: { path: 'provider-secret.txt' },
      },
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      read,
    );
    await vi.waitFor(() => expect(emitted).toHaveLength(3));
    expect(execute).not.toHaveBeenCalled();
    const identity = emitted[2];
    expect(identity).toMatchObject({
      phase: 'operation',
      kind: 'read',
      id: expect.any(String),
      state: 'requested',
    });
    allow();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(emitted[3]).toEqual({ ...identity, state: 'starting' });
    expect(emitted[4]).toEqual({ ...identity, state: 'running' });
    finish();
    await result;
    expect(emitted.at(-1)).toEqual({ round: 1, phase: 'idle' });
    sequence++;
    const second = begin.call(router, taskId, turnId, 2, () => sequence === 2);
    first.body();
    read('running', 'fileRead');
    expect(emitted.at(-1)).toEqual({ round: 2, phase: 'waiting' });
    const shell = second.operation('provider-shell');
    shell('requested', 'shell');
    shell('starting', 'shell');
    shell('running', 'shell');
    expect(router.persistence.preparedCommandId).toHaveBeenCalledWith(
      taskId,
      turnId,
      'provider-shell',
    );
    expect(emitted.at(-1)).toEqual({
      round: 2,
      phase: 'operation',
      kind: 'command',
      id: commandId,
      state: 'starting',
    });
    shell('finished', 'shell');
    router.turnRuntimes.clear();
    second.body();
    expect(emitted.at(-1)).toEqual({ round: 2, phase: 'idle' });
    expect(JSON.stringify(emitted)).not.toContain('provider-');
  });

  it('enters Provider synthesis only at the final tool-free boundary', async () => {
    const changeStage = vi.fn(() => ({ type: 'stage.changed' }));
    const publish = vi.fn();
    const fakeRouter = {
      persistence: { changeStage },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      turnRuntimes: new Map([['turn-provider', 'provider']]),
      publish,
    };
    const beginProviderSynthesis = Reflect.get(IpcRouter.prototype, 'beginProviderSynthesis') as (
      this: typeof fakeRouter,
      taskId: string,
      turnId: string,
    ) => Promise<void>;

    await beginProviderSynthesis.call(fakeRouter, 'task-provider', 'turn-provider');

    expect(changeStage).toHaveBeenCalledWith('task-provider', 'turn-provider', 'synthesizing');
    expect(publish).toHaveBeenCalledWith({ type: 'stage.changed' });
  });

  it('settles CLI canonical completion through its real terminal adapter', async () => {
    const finishAndAdvance = vi.fn();
    const handleRuntimeFailure = vi.fn();
    const teamRequiredTurns = new Set<string>();
    const fakeRouter = {
      teamRequiredTurns,
      teamCoordinator: {
        get: () => ({ workers: [], executions: [] }),
        listWorkerStops: () => [],
        workspaceRefusalSince: () => null,
      },
      persistence: { getTurnCreatedAt: vi.fn(() => '2024-01-01T00:00:00.000Z') },
      resolvedModelByTurn: new Map<string, string>(),
      finishAndAdvance,
      handleRuntimeFailure,
    };
    const completeCanonicalTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeCanonicalTeamTurn',
    ) as (
      this: typeof fakeRouter,
      kind: 'codex' | 'claude',
      taskId: string,
      turnId: string,
      resolvedModel: string | undefined,
      finalText: string | undefined,
    ) => Promise<'completed' | 'failed'>;

    const diagnosticInput =
      'そもそもなぜsprint-coder-teamが使えないのか調査して。ログファイルを見て';
    expect(requiresTeamWorkersInput(diagnosticInput)).toBe(false);
    await expect(
      completeCanonicalTeamTurn.call(
        fakeRouter,
        'codex',
        'task-191',
        'turn-191',
        'gpt-5.6-sol',
        '調査結果',
      ),
    ).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith(
      'task-191',
      'turn-191',
      'completed',
      '調査結果',
    );
    expect(handleRuntimeFailure).not.toHaveBeenCalled();

    finishAndAdvance.mockClear();
    teamRequiredTurns.add('turn-191');
    await expect(
      completeCanonicalTeamTurn.call(
        fakeRouter,
        'codex',
        'task-191',
        'turn-191',
        undefined,
        '部分回答',
      ),
    ).resolves.toBe('failed');
    expect(finishAndAdvance).not.toHaveBeenCalled();
    expect(handleRuntimeFailure).toHaveBeenCalledWith(
      'codex',
      'task-191',
      'turn-191',
      expect.objectContaining({ code: 'RUNTIME_FAILED' }),
      undefined,
      'team_workers_missing',
    );
    expect(handleRuntimeFailure).not.toHaveBeenCalledWith(
      'codex',
      'task-191',
      'turn-191',
      expect.objectContaining({ code: 'RUNTIME_PROTOCOL_ERROR' }),
    );
  });

  it('does not fail a canonical Team Turn whose only Worker the user dismissed mid-Turn (issue #543)', async () => {
    const finishAndAdvance = vi.fn();
    const handleRuntimeFailure = vi.fn();
    const teamRequiredTurns = new Set<string>(['turn-543']);
    const fakeRouter = {
      teamRequiredTurns,
      teamCoordinator: {
        get: () => ({
          workers: [
            {
              id: 'worker-543',
              kind: 'worker',
              state: 'stopped',
              createdAt: '2026-01-01T00:00:20.000Z',
            },
          ],
          executions: [],
        }),
        listWorkerStops: () => [],
        workspaceRefusalSince: () => null,
      },
      persistence: { getTurnCreatedAt: vi.fn(() => '2026-01-01T00:00:10.000Z') },
      resolvedModelByTurn: new Map<string, string>(),
      finishAndAdvance,
      handleRuntimeFailure,
    };
    const completeCanonicalTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeCanonicalTeamTurn',
    ) as (
      this: typeof fakeRouter,
      kind: 'codex' | 'claude',
      taskId: string,
      turnId: string,
      resolvedModel: string | undefined,
      finalText: string | undefined,
    ) => Promise<'completed' | 'failed'>;

    await expect(
      completeCanonicalTeamTurn.call(
        fakeRouter,
        'codex',
        'task-543',
        'turn-543',
        'gpt-5.6-sol',
        '調査結果',
      ),
    ).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith(
      'task-543',
      'turn-543',
      'completed',
      '調査結果',
    );
    expect(handleRuntimeFailure).not.toHaveBeenCalled();

    // A Worker hired and stopped in an *earlier* Turn (created before this required Turn
    // started) must still fail the Turn closed — it is not proof this Turn hired anyone (AC3).
    finishAndAdvance.mockClear();
    fakeRouter.teamCoordinator.get = () => ({
      workers: [
        {
          id: 'worker-543',
          kind: 'worker',
          state: 'stopped',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      executions: [],
    });
    await expect(
      completeCanonicalTeamTurn.call(
        fakeRouter,
        'codex',
        'task-543',
        'turn-543',
        undefined,
        '部分回答',
      ),
    ).resolves.toBe('failed');
    expect(finishAndAdvance).not.toHaveBeenCalled();
    expect(handleRuntimeFailure).toHaveBeenCalledWith(
      'codex',
      'task-543',
      'turn-543',
      expect.objectContaining({ code: 'RUNTIME_FAILED' }),
      undefined,
      'team_workers_missing',
    );
  });

  it('does not fail a canonical Team Turn that assigned an earlier Turn Worker the user then dismissed (issue #586)', async () => {
    const finishAndAdvance = vi.fn();
    const handleRuntimeFailure = vi.fn();
    // The only Worker was hired in the previous Turn; this Turn was created at 00:00:10.
    let executions: { assigneeAgentId: string; assignedAt: string }[] = [
      { assigneeAgentId: 'worker-586', assignedAt: '2026-01-01T00:00:20.000Z' },
    ];
    let workerStops = [{ agentId: 'worker-586', stoppedAt: '2026-01-01T00:00:30.000Z' }];
    const listWorkerStops = vi.fn(() => workerStops);
    const fakeRouter = {
      teamRequiredTurns: new Set<string>(['turn-586']),
      teamCoordinator: {
        get: () => ({
          workers: [
            {
              id: 'worker-586',
              kind: 'worker',
              state: 'stopped',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          executions,
        }),
        listWorkerStops,
        workspaceRefusalSince: () => null,
      },
      persistence: { getTurnCreatedAt: vi.fn(() => '2026-01-01T00:00:10.000Z') },
      resolvedModelByTurn: new Map<string, string>(),
      finishAndAdvance,
      handleRuntimeFailure,
    };
    const completeCanonicalTeamTurn = Reflect.get(
      IpcRouter.prototype,
      'completeCanonicalTeamTurn',
    ) as (
      this: typeof fakeRouter,
      kind: 'codex' | 'claude',
      taskId: string,
      turnId: string,
      resolvedModel: string | undefined,
      finalText: string | undefined,
    ) => Promise<'completed' | 'failed'>;
    const complete = () =>
      completeCanonicalTeamTurn.call(
        fakeRouter,
        'claude',
        'task-586',
        'turn-586',
        undefined,
        '続きの結果',
      );

    // Assigned in this Turn and dismissed while it ran.
    await expect(complete()).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith(
      'task-586',
      'turn-586',
      'completed',
      '続きの結果',
    );
    expect(listWorkerStops).toHaveBeenCalledWith('task-586');

    // Dismissed in this Turn without being assigned in it: the stop record alone is the proof.
    finishAndAdvance.mockClear();
    executions = [];
    await expect(complete()).resolves.toBe('completed');
    expect(finishAndAdvance).toHaveBeenLastCalledWith(
      'task-586',
      'turn-586',
      'completed',
      '続きの結果',
    );
    expect(handleRuntimeFailure).not.toHaveBeenCalled();

    // #197 is kept: neither hired, assigned nor stopped in this Turn -> fails closed as before.
    finishAndAdvance.mockClear();
    executions = [{ assigneeAgentId: 'worker-586', assignedAt: '2026-01-01T00:00:03.000Z' }];
    workerStops = [{ agentId: 'worker-586', stoppedAt: '2026-01-01T00:00:05.000Z' }];
    await expect(complete()).resolves.toBe('failed');
    expect(finishAndAdvance).not.toHaveBeenCalled();
    expect(handleRuntimeFailure).toHaveBeenCalledWith(
      'claude',
      'task-586',
      'turn-586',
      expect.objectContaining({
        code: 'RUNTIME_FAILED',
        userMessage: expect.stringContaining('Team MCP Workerが1名も作成されませんでした'),
      }),
      undefined,
      'team_workers_missing',
    );
  });
});

describe('Provider workspace tool capability fallback', () => {
  it('recognizes only complete workspace reads as verification evidence', () => {
    const complete = {
      rootId: 'root-1',
      path: 'generated/file.ts',
      content: 'verified',
      truncated: false,
    } as const;

    expect(isCompleteProviderWorkspaceRead(complete)).toBe(true);
    expect(
      isCompleteProviderWorkspaceRead({
        ...complete,
        source: { kind: 'team-result', executionId: 'child' },
      }),
    ).toBe(false);
    expect(isCompleteProviderWorkspaceRead({ ...complete, truncated: true })).toBe(false);
    expect(isCompleteProviderWorkspaceRead({ ...complete, content: undefined })).toBe(false);
  });

  it('records directory changes without treating them as Edit Saga assurance subjects', () => {
    const directory = {
      rootId: 'root-1',
      path: 'generated',
      state: 'committed',
      kind: 'add',
    } as const;
    const file = { ...directory, path: 'generated/file.ts', sagaId: 'saga-1' } as const;

    expect(isCommittedProviderWorkspaceChange(directory)).toBe(true);
    expect(isCommittedProviderWorkspaceMutation(directory)).toBe(false);
    expect(isCommittedProviderWorkspaceChange(file)).toBe(true);
    expect(isCommittedProviderWorkspaceMutation(file)).toBe(true);
  });

  it('publishes tools for supported or unknown protocols, but never explicit unsupported models', () => {
    expect(providerWorkspaceToolsEligible(false, 1, true)).toBe(true);
    expect(providerWorkspaceToolsEligible(false, 1, null)).toBe(true);
    expect(providerWorkspaceToolsEligible(false, 1, undefined)).toBe(true);
    expect(providerWorkspaceToolsEligible(false, 1, false)).toBe(false);
    expect(providerWorkspaceToolsEligible(true, 1, true)).toBe(true);
    expect(providerWorkspaceToolsEligible(true, 0, true)).toBe(true);
    expect(providerWorkspaceToolsEligible(false, 0, true)).toBe(false);
  });

  it('allows Skill creation on managed ACP connections but not text-only API models or Mock', () => {
    const available = Reflect.get(IpcRouter.prototype, 'skillInstallAvailable') as (
      this: unknown,
      taskId: string,
    ) => boolean;
    const find = vi.fn(() => ({ toolCalling: { value: false } }));
    const router = (selection: unknown) => ({
      persistence: { getTaskModelSelection: () => selection, getRuntime: () => 'mock' },
      modelCatalog: { find },
    });
    expect(available.call(router(null), 'task-1')).toBe(false);
    expect(
      available.call(
        router({
          connectionId: 'api-connection',
          requestedProvider: 'openai',
          requestedModel: 'text-only',
        }),
        'task-1',
      ),
    ).toBe(false);
    expect(
      available.call(
        router({
          connectionId: 'builtin:opencode-cli',
          requestedProvider: 'opencode',
          requestedModel: 'available',
        }),
        'task-1',
      ),
    ).toBe(true);
    expect(find).toHaveBeenCalledExactlyOnceWith('api-connection', 'text-only');
  });

  it.each(['context_length_exceeded', 'http_400'] as const)(
    'routes a tool-bound Provider turn after %s',
    async (providerCode) => {
      const taskId = 'input-limit-task';
      const turnId = 'input-limit-turn';
      const connection = {
        id: 'test-connection',
        providerId: 'localai',
        runtimeKind: 'openai_compatible',
      };
      const execute = vi.fn(async function* (
        _connection: unknown,
        _request: { tools?: readonly unknown[] },
      ) {
        if (execute.mock.calls.length === 1) {
          yield {
            type: 'error' as const,
            error: {
              category: 'invalid_request' as const,
              message: 'private-fixture-1639',
              retryable: false,
              retryAfterMs: null,
              providerCode,
            },
          };
          return;
        }
        yield { type: 'output_delta' as const, text: 'reply after retry' };
        yield { type: 'completed' as const, stopReason: 'stop' };
      });
      const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
      const diagnostic = vi.fn((_taskId, _turnId, value: unknown) => value);
      const recordTurnToolsDisabled = vi.fn(() => ({ type: 'tools.disabled' }));
      const dispatch = vi.fn();
      const finishAndAdvance = vi.fn();
      const completeProviderTeamTurn = vi.fn().mockResolvedValue('completed');
      const router = Object.assign(Object.create(IpcRouter.prototype), {
        canceledRuntimeTurns: new Set<string>(),
        turnRuntimes: new Map([[turnId, 'provider']]),
        providerAbortByTurn: new Map(),
        providerExecutionIdByTurn: new Map(),
        turnMessageIds: new Map(),
        managedWorkerTurn: new Map(),
        managedWorkerCall: new Map(),
        providerVerification: {
          requireVerifiedForExecution: vi.fn().mockResolvedValue(connection),
        },
        providerRegistry: { resolve: () => ({ execute, cancel: vi.fn() }) },
        modelCatalog: { find: () => ({ toolCalling: { value: null } }) },
        permissionBroker: {
          evaluate: () => ({
            decision: 'allow',
            reason: 'test',
            policyEpoch: 1,
            evaluationTrace: [],
            permit: { id: 'test' },
          }),
          revalidate: () => ({ valid: true, reason: 'test' }),
        },
        persistence: {
          getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
          getProviderConnection: () => connection,
          getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
          getActiveTurnId: () => turnId,
          readTurnWorkspaceSetForTask: () => null,
          changeStage: vi.fn(() => ({ type: 'stage.changed' })),
          recordTurnProgress: vi.fn(() => null),
          appendDelta,
          recordTurnToolsDisabled,
          recordRuntimeFailureDiagnostic: diagnostic,
        },
        mailbox: { run: async (_id: string, action: () => unknown) => action() },
        publish: vi.fn(),
        finishAndAdvance,
        ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
        prepareContext: () => ({ fragments: [], projectItems: [], projectSnapshotDigest: null }),
        prepareProviderTurnImageAttachments: () => undefined,
        providerEgressTrustForConnection: () => 'trusted-local',
        managedCodingHarness: {
          broker: { dispatch },
          startTurn: () => ({
            digest: 'a'.repeat(64),
            providerId: connection.providerId,
            entries: [{ providerName: 'read_file', inputSchema: { type: 'object' } }],
          }),
          finishTurn: vi.fn(),
        },
        teamCoordinator: { hasUnfinishedTeamWork: () => false },
        applyProviderTurnEvent: vi.fn(),
        completeProviderTeamTurn,
        cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
      });
      const start = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
        started: unknown,
        connectionId: string,
        teamTurn: boolean,
      ) => Promise<void>;
      await start.call(
        router,
        {
          turnId,
          text: 'Read the notes once',
          skills: [],
          event: { type: 'turn.accepted', taskId, userMessage: { id: 'input-limit-user' } },
          modelSelection: {
            connectionId: connection.id,
            requestedProvider: connection.providerId,
            requestedModel: 'test-model',
          },
          workspaceSet: providerTestWorkspace('root-1'),
        },
        connection.id,
        false,
      );

      expect(execute.mock.calls[0]?.[1].tools).toHaveLength(1);
      expect(dispatch).not.toHaveBeenCalled();
      if (providerCode === 'context_length_exceeded') {
        expect(execute).toHaveBeenCalledOnce();
        expect(recordTurnToolsDisabled).not.toHaveBeenCalled();
        expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
          taskId,
          turnId,
          expect.any(String),
          '入力上限を超えました。履歴を短くするか、サーバーの上限を広げて再試行してください。',
        );
        expect(diagnostic).toHaveBeenCalledOnce();
        expect(diagnostic.mock.calls[0]?.[2]).toMatchObject({ providerCode, retryable: false });
        expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('private-fixture-1639');
        expect(finishAndAdvance).toHaveBeenCalledExactlyOnceWith(taskId, turnId, 'failed');
        expect(completeProviderTeamTurn).not.toHaveBeenCalled();
      } else {
        expect(execute).toHaveBeenCalledTimes(2);
        expect(execute.mock.calls[1]?.[1].tools ?? []).toHaveLength(0);
        expect(recordTurnToolsDisabled).toHaveBeenCalledExactlyOnceWith(taskId, turnId);
        expect(diagnostic).not.toHaveBeenCalled();
        expect(completeProviderTeamTurn).toHaveBeenCalledOnce();
      }
    },
  );

  it('retries unknown capability exactly once without tools only on a side-effect-free invalid request', () => {
    const base = {
      ordinal: 1,
      workspaceToolsBound: true,
      toolCalling: null,
      errorCategory: 'invalid_request' as const,
      providerCode: null,
      toolCallCount: 0,
      outputLength: 0,
    };
    expect(shouldRetryProviderWithoutTools(base)).toBe(true);
    for (const providerCode of [
      'gemini_prompt_blocked',
      'gemini_response_filtered',
      'output_token_limit',
    ])
      expect(shouldRetryProviderWithoutTools({ ...base, providerCode })).toBe(false);
    expect(shouldRetryProviderWithoutTools({ ...base, ordinal: 2 })).toBe(false);
    expect(shouldRetryProviderWithoutTools({ ...base, toolCalling: true })).toBe(false);
    expect(shouldRetryProviderWithoutTools({ ...base, toolCallCount: 1 })).toBe(false);
    expect(shouldRetryProviderWithoutTools({ ...base, outputLength: 1 })).toBe(false);
    expect(shouldRetryProviderWithoutTools({ ...base, errorCategory: 'rate_limited' })).toBe(false);
  });

  it('preserves policy denial and upgrades only command allows to explicit approval', () => {
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'allow', reason: 'project_settings_allow' },
        true,
        'auto',
      ),
    ).toEqual({
      decision: 'allow',
      reason: 'project_settings_allow',
    });
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'deny', reason: 'immutable_deny' },
        true,
        'ask',
      ),
    ).toEqual({ decision: 'deny', reason: 'immutable_deny' });
    const beforeExecute = () => true;
    for (const preset of ['ask', 'auto'] as const)
      expect(
        requireExplicitProviderCommandApproval(
          { decision: 'allow', reason: 'remembered_grant', beforeExecute },
          true,
          preset,
        ),
      ).toEqual({
        decision: 'approval_required',
        reason: 'provider_command_requires_explicit_approval',
        beforeExecute,
      });
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'allow', reason: 'preset_auto_safe', beforeExecute },
        false,
        'ask',
      ),
    ).toEqual({ decision: 'allow', reason: 'preset_auto_safe', beforeExecute });
  });

  it('runs a command the Full preset allowed without asking again, but keeps its denials', () => {
    const beforeExecute = () => true;
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'allow', reason: 'preset_full', beforeExecute },
        true,
        'full',
      ),
    ).toEqual({ decision: 'allow', reason: 'preset_full', beforeExecute });
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'deny', reason: 'immutable_deny' },
        true,
        'full',
      ),
    ).toEqual({ decision: 'deny', reason: 'immutable_deny' });
    expect(
      requireExplicitProviderCommandApproval(
        { decision: 'approval_required', reason: 'preset_full_unknown' },
        true,
        'full',
      ),
    ).toEqual({ decision: 'approval_required', reason: 'preset_full_unknown' });
  });

  it('asks before disclosing a file unless the Full preset already allowed that disclosure', () => {
    const asks = (evaluationReason: string) =>
      providerDisclosureRequiresExplicitApproval({
        capability: 'workspace.read',
        hasDisclosure: true,
        evaluationReason,
      });

    expect(asks('preset_full_unknown')).toBe(true);
    expect(asks('preset_auto_safe')).toBe(true);
    expect(asks('narrow_allow')).toBe(true);
    expect(asks('preset_full_disclosure')).toBe(false);
    expect(asks('preset_auto_redacted_read')).toBe(false);
    expect(
      providerDisclosureRequiresExplicitApproval({
        capability: 'workspace.read',
        hasDisclosure: false,
        evaluationReason: 'preset_auto_safe',
      }),
    ).toBe(false);
    expect(
      providerDisclosureRequiresExplicitApproval({
        capability: 'workspace.write',
        hasDisclosure: true,
        evaluationReason: 'preset_full',
      }),
    ).toBe(false);
  });

  it('records an Auto preset rule allow as narrow_allow, Workspace edits included (issue #526)', () => {
    const source = (evaluationReason: string, reviewed = false) =>
      autoPermissionDecisionSource({ reviewed, evaluationReason });

    expect(source('preset_auto_safe')).toBe('narrow_allow');
    expect(source('preset_auto_safe_edit')).toBe('narrow_allow');
    expect(source('preset_auto_redacted_read')).toBe('narrow_allow');
    expect(source('immutable_protected_resource')).toBe('policy');
    expect(source('preset_auto_unknown')).toBe('policy');
    expect(source('reviewer_safe', true)).toBe('reviewer');
  });
});

// issue #526: a batch apply_patch (or a rename) touches several paths, but its permission request
// has one resource. Evaluating it as the first path let a protected later path (or a protected
// rename destination) ride on a Workspace-classified request: auto-allowed by preset_auto_safe_edit,
// allowed by preset_full, or offered as an ordinary approval card. These run the Main Turn path
// and the Team Worker path the way `evaluateToolPermission` does: facts and guard from
// `toolPermissionFacts`, then PermissionBroker (trusted-facts check and policy) per capability.
describe('toolPermissionFacts over every path an Edit Saga call touches (issue #526)', () => {
  type Decision = 'allow' | 'deny' | 'approval_required';
  type Authority = 'sealed-team-isolation' | undefined;

  async function classifiableRoot(): Promise<string> {
    // tmpdir() sits under AppData on Windows, which would classify every file as app-private.
    const base = process.platform === 'win32' ? process.cwd() : tmpdir();
    const root = await mkdtemp(join(base, '.sprint-coder-issue-526-'));
    await mkdir(join(root, '.git', 'hooks'), { recursive: true });
    await mkdir(join(root, '.codex'));
    await mkdir(join(root, 'secrets'), { recursive: true });
    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'notes.txt'), 'notes\n');
    return realpath(root);
  }

  async function captureRequest(
    root: string,
    providerName: 'apply_patch' | 'create_file',
    input: Record<string, unknown>,
  ): Promise<{ request: ToolAuthorizationRequest; workspace: EffectiveWorkspaceSet }> {
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'e'.repeat(64),
    };
    let captured: ToolAuthorizationRequest | undefined;
    const tools = new ManagedCodingHarness({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        captured = request;
        return { decision: 'deny', reason: 'captured' };
      },
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          throw new Error('authorization must stop this call');
        },
        policyEpochFor: () => 1,
      },
    });
    const context = {
      taskId: 'task-526',
      turnId: 'turn-526',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'codex');
    await expect(
      tools.broker.dispatch({ ...context, callId: 'call-526', providerName, input }),
    ).rejects.toThrow(/authorization deny/u);
    if (captured === undefined) throw new Error('authorizer was not reached');
    return { request: captured, workspace };
  }

  function decide(
    request: ToolAuthorizationRequest,
    workspace: EffectiveWorkspaceSet,
    preset: 'ask' | 'auto' | 'full',
    workspaceAuthority: Authority,
  ): { decision: Decision; reasons: string[] } {
    const broker = new PermissionBroker({
      getPermissionPolicy: () => ({
        preset,
        policyEpoch: 1,
        expandedPolicy: expandAccessPreset(preset),
        revokedCapabilities: [],
      }),
      listPermissionGrants: () => [],
    } as never);
    const decisions = request.entry.requiredCapabilities.map((capability) => {
      const { facts, pathGuard } = toolPermissionFacts(request, capability, workspaceAuthority);
      const sandboxProfile = sandboxProfileForToolAuthorization(
        request.entry.implementationKind,
        capability,
      );
      const ceiling = {
        entries: [
          {
            capability,
            resourceSet: facts.resourceSet,
            operations: [facts.operation],
            expiresAt: '2099-01-01T00:00:00.000Z',
            providerEgress: ['none' as const],
            sandboxProfiles: [sandboxProfile],
          },
        ],
        maxWorkerDepth: 0,
        maxConcurrentWorkers: 0,
      };
      return broker.preview({
        taskId: request.context.taskId,
        request: {
          taskId: request.context.taskId,
          subjectId: facts.subjectId,
          capability,
          resource: facts.resource,
          operation: facts.operation,
          providerEgress: 'none',
          sandboxProfile,
          executionSpecDigest: facts.specDigest,
          reviewerInputDigest: 'c'.repeat(64),
          risk: request.entry.risk,
        },
        basePolicy: {
          managedDeny: [],
          projectDeny: [],
          parentCeiling: ceiling,
          modeCeiling: ceiling,
          sandbox: { feasible: true, profile: sandboxProfile },
        },
        now: '2026-09-25T00:00:00.000Z',
        workspace,
        ...(pathGuard === undefined ? {} : { pathGuard }),
        ...(workspaceAuthority === undefined ? {} : { workspaceAuthority }),
      });
    });
    // Combined the way ApprovalCoordinator.authorizeTool combines capabilities.
    const decision: Decision = decisions.some(({ decision }) => decision === 'deny')
      ? 'deny'
      : decisions.some(({ decision }) => decision === 'approval_required')
        ? 'approval_required'
        : 'allow';
    return { decision, reasons: decisions.map(({ reason }) => reason) };
  }

  const protectedCalls = [
    [
      'a protected folder followed by a credential',
      {
        operations: [
          { kind: 'add', path: '.codex/notes.txt', content: 'notes' },
          { kind: 'add', path: '.codex/auth.json', content: '{}' },
        ],
      },
    ],
    [
      'a second add under .git/hooks',
      {
        operations: [
          { kind: 'add', path: 'notes-2.txt', content: 'x\n' },
          { kind: 'add', path: '.git/hooks/post-checkout', content: '#!/bin/sh\n' },
        ],
      },
    ],
    [
      'a second add of .env',
      {
        operations: [
          { kind: 'add', path: 'notes-2.txt', content: 'x\n' },
          { kind: 'add', path: '.env', content: 'TOKEN=x\n' },
        ],
      },
    ],
    [
      'a rename whose destination is a Git hook',
      {
        operations: [
          {
            kind: 'rename',
            path: 'notes.txt',
            destination: '.git/hooks/pre-commit',
            revision: { version: 1, tokenId: 'token-526' },
          },
        ],
      },
    ],
    [
      'a second read guard in a protected directory',
      {
        operations: [
          { kind: 'add', path: 'notes-2.txt', content: 'x\n' },
          { kind: 'add', path: 'secrets/plain.txt', content: 'x\n' },
        ],
      },
    ],
  ] as const;

  for (const workspaceAuthority of [undefined, 'sealed-team-isolation'] as const) {
    const lane = workspaceAuthority === undefined ? 'Main Turn' : 'Team Worker';

    it(lane + ': allows a .codex edit only under Full', async () => {
      const root = await classifiableRoot();
      try {
        const { request, workspace } = await captureRequest(root, 'apply_patch', {
          operations: [{ kind: 'add', path: '.codex/notes.txt', content: 'notes' }],
        });
        expect(decide(request, workspace, 'full', workspaceAuthority).decision).toBe('allow');
        for (const preset of ['ask', 'auto'] as const)
          expect(decide(request, workspace, preset, workspaceAuthority).decision).toBe('deny');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each(protectedCalls)(
      `${lane}: denies a batch with %s under every preset`,
      async (_case, input) => {
        const root = await classifiableRoot();
        try {
          const { request, workspace } = await captureRequest(root, 'apply_patch', input);
          for (const preset of ['auto', 'full', 'ask'] as const)
            expect(decide(request, workspace, preset, workspaceAuthority)).toMatchObject({
              decision: 'deny',
              reasons: expect.arrayContaining(['immutable_protected_resource']),
            });
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it(`${lane}: auto-allows a batch that stays inside the Workspace and asks under Ask`, async () => {
      const root = await classifiableRoot();
      try {
        const { request, workspace } = await captureRequest(root, 'apply_patch', {
          operations: [
            { kind: 'add', path: 'notes-2.txt', content: 'x\n' },
            { kind: 'add', path: 'docs/guide.txt', content: 'y\n' },
          ],
        });
        expect(decide(request, workspace, 'auto', workspaceAuthority)).toEqual({
          decision: 'allow',
          reasons: ['preset_auto_safe', 'preset_auto_safe_edit'],
        });
        expect(decide(request, workspace, 'full', workspaceAuthority)).toMatchObject({
          decision: 'allow',
          reasons: ['preset_auto_safe', 'preset_full'],
        });
        expect(decide(request, workspace, 'ask', workspaceAuthority)).toMatchObject({
          decision: 'approval_required',
        });
        // The approval card still describes the batch as a whole, as it did before #526.
        expect(approvalFactsForTool(request, 'workspace.write')).toMatchObject({
          resourceSet: { kind: 'workspace' },
          operation: 'write',
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it(`${lane}: keeps the single-path outcome unchanged`, async () => {
      const root = await classifiableRoot();
      try {
        const plain = await captureRequest(root, 'create_file', {
          path: 'fresh.txt',
          content: 'x\n',
        });
        expect(decide(plain.request, plain.workspace, 'auto', workspaceAuthority)).toEqual({
          decision: 'allow',
          reasons: ['preset_auto_safe_edit'],
        });
        expect(decide(plain.request, plain.workspace, 'ask', workspaceAuthority)).toMatchObject({
          decision: 'approval_required',
        });
        const secret = await captureRequest(root, 'create_file', { path: '.env', content: 'x' });
        for (const preset of ['auto', 'full', 'ask'] as const)
          expect(decide(secret.request, secret.workspace, preset, workspaceAuthority)).toEqual({
            decision: 'deny',
            reasons: ['immutable_protected_resource'],
          });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

// Issue #836: a high-risk request in a Workspace whose root sits in a protected place is refused by
// the policy (immutable_protected_resource), not by the trusted-facts check that #830 explained, so
// the model and the person were only told `permission_denied`. This runs the Main Turn path: the
// managed harness, ApprovalCoordinator, IpcRouter.evaluateToolPermission and a real PermissionBroker.
describe('a high-risk call in a Workspace under a protected location (issue #836)', () => {
  const protectedReason =
    'このWorkspaceは保護された場所（アプリの内部データの場所（AppData など））にあるため、AIはここでファイルの読み書きができません（コマンドの実行はほかの場所と同じ扱いで、承認の要否は権限の設定に従います）。ドキュメントなど通常のフォルダーへ移動してから、プロジェクトのフォルダーに設定し直してください。';

  async function dispatchCreateFile(
    root: string,
    preset: AccessPreset,
    path = 'fresh.txt',
  ): Promise<unknown> {
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'my-app', role: 'primary', status: 'available' },
      ],
      digest: 'e'.repeat(64),
    };
    const audits: { reason: string }[] = [];
    const permissionBroker = new PermissionBroker({
      getPermissionPolicy: () => ({
        preset,
        policyEpoch: 1,
        expandedPolicy: expandAccessPreset(preset),
        revokedCapabilities: [],
      }),
      listPermissionGrants: () => [],
      readTurnWorkspaceSetForTask: () => workspace,
      commitPermissionEvaluation: (_taskId: string, _request: unknown, evaluation: never) => {
        audits.push(evaluation);
        return undefined;
      },
    } as never);
    const router = Object.create(IpcRouter.prototype) as {
      evaluateToolPermission(
        request: ToolAuthorizationRequest,
        capability: string,
      ): Promise<ToolAuthorizationDecision>;
    };
    Object.assign(router, {
      managedWorkerCall: new Map(),
      autoReviewer: AutoReviewer.createProduction(),
      publish: () => undefined,
      permissionBroker,
    });
    const coordinator = new ApprovalCoordinator({
      persistence: {} as never,
      now: () => '2026-10-18T00:00:00.000Z',
      expiresAt: () => '2026-10-18T01:00:00.000Z',
      getCurrentPolicyEpoch: () => 1,
      isTurnActive: () => true,
      evaluatePermission: ({ capability, request }) =>
        router.evaluateToolPermission(request, capability),
      publish: () => undefined,
    });
    const tools = new ManagedCodingHarness({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request, control) => coordinator.authorizeTool(request, control),
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          throw new Error('authorization must stop this call');
        },
        policyEpochFor: () => 1,
      },
    });
    const context = {
      taskId: 'task-836',
      turnId: 'turn-836',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'codex');
    const error = await tools.broker
      .dispatch({
        ...context,
        callId: 'call-836',
        providerName: 'create_file',
        input: { path, content: 'x\n' },
      })
      .then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
    // The audit keeps the policy's own code; only what the call is told changes.
    expect(audits.map(({ reason }) => reason)).toEqual(['immutable_protected_resource']);
    return error;
  }

  it.each(['auto', 'ask'] as const)(
    'stays denied under %s and tells the model why, in the words #830 uses',
    async (preset) => {
      const base = process.platform === 'win32' ? process.cwd() : tmpdir();
      const testRoot = await mkdtemp(join(base, '.sprint-coder-issue-836-'));
      try {
        const root = join(testRoot, 'AppData', 'Local', 'Temp', 'my-app');
        await mkdir(root, { recursive: true });
        const error = await dispatchCreateFile(await realpath(root), preset);
        expect(error).toBeInstanceOf(ToolAuthorizationDeniedError);
        expect((error as ToolAuthorizationDeniedError).authorization).toMatchObject({
          decision: 'deny',
          reason: protectedReason,
        });
        expect(JSON.parse(providerWorkspaceToolFailure(error))).toEqual({
          ok: false,
          error: { code: 'PERMISSION_DENIED', message: protectedReason },
        });
      } finally {
        await rm(testRoot, { recursive: true, force: true });
      }
    },
  );

  it('keeps the policy code for a protected file inside an ordinary Workspace', async () => {
    const base = process.platform === 'win32' ? process.cwd() : tmpdir();
    const root = await mkdtemp(join(base, '.sprint-coder-issue-836-plain-'));
    try {
      const error = await dispatchCreateFile(await realpath(root), 'auto', '.env');
      expect((error as ToolAuthorizationDeniedError).authorization).toMatchObject({
        decision: 'deny',
        reason: 'immutable_protected_resource',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// Adversarial IPC hardening (Phase 7, IMPLEMENTATION_PLAN §10.4, NFR-SEC-03). Two independent
// properties are proven here without needing a live BrowserWindow/WebContents:
//
// 1. Sender/frame authenticity (`isTrustedIpcSender`) — the exact pure predicate `IpcRouter`'s
//    private `validateSender` delegates to (see ipc.ts). Electron's real IPC transport cannot be
//    driven headlessly in a unit test, so this predicate is extracted specifically so its logic
//    is directly testable; end-to-end wiring is exercised by the app's e2e suite through a real
//    window (owned by a concurrent workstream — not duplicated here).
// 2. Envelope/payload schema validation — the *exact* zod schemas `IpcRouter.handle`/
//    `handleMutation` feed every registered channel's payload through via
//    `commandEnvelopeSchema(inputSchema).parse(raw)`. `CHANNEL_INPUT_SCHEMAS` below mirrors each
//    `this.handle(...)`/`this.handleMutation(...)` registration in ipc.ts's `register()`; a meta
//    test asserts this map's key set never silently drifts out of sync with IPC_CHANNELS.

describe('isTrustedIpcSender', () => {
  const expected = { expectedSenderId: 7, trustedRendererOrigin: 'app://bundle' };

  it('trusts the exact window sender on its own top main frame at the pinned app:// origin', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'app://bundle/index.html' },
        expected,
      ),
    ).toBe(true);
  });

  it('rejects a different sender id (a foreign WebContents, e.g. a devtools or hidden window)', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 99, isMainFrame: true, frameUrl: 'app://bundle/index.html' },
        expected,
      ),
    ).toBe(false);
  });

  it('rejects a null senderFrame (frame already destroyed / detached)', () => {
    expect(isTrustedIpcSender({ senderId: 7, isMainFrame: true, frameUrl: null }, expected)).toBe(
      false,
    );
  });

  it('rejects a non-top (child/iframe) frame even from the trusted sender id', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: false, frameUrl: 'app://bundle/index.html' },
        expected,
      ),
    ).toBe(false);
  });

  it('rejects an app:// URL at any host other than the pinned "bundle" host', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'app://evil/index.html' },
        expected,
      ),
    ).toBe(false);
  });

  it('rejects a dev-server origin string smuggled as an app:// URL', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'app://bundle.evil.test/index.html' },
        expected,
      ),
    ).toBe(false);
  });

  it('rejects an http(s) origin even when the host substring matches (no substring/prefix matching)', () => {
    const httpExpected = { expectedSenderId: 7, trustedRendererOrigin: 'http://localhost:5173' };
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'http://localhost:51730/' },
        httpExpected,
      ),
    ).toBe(false);
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'http://evil.test/?http://localhost:5173' },
        httpExpected,
      ),
    ).toBe(false);
  });

  it('rejects a scheme swap (https instead of the pinned app://) even with a matching host', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'https://bundle/index.html' },
        expected,
      ),
    ).toBe(false);
  });

  it('rejects a differing dev-server port (origin must match exactly)', () => {
    const httpExpected = { expectedSenderId: 7, trustedRendererOrigin: 'http://localhost:5173' };
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'http://localhost:5174/' },
        httpExpected,
      ),
    ).toBe(false);
  });

  it('denies (never throws) on a structurally unparsable frame URL', () => {
    expect(() =>
      isTrustedIpcSender({ senderId: 7, isMainFrame: true, frameUrl: 'not a url' }, expected),
    ).not.toThrow();
    expect(
      isTrustedIpcSender({ senderId: 7, isMainFrame: true, frameUrl: 'not a url' }, expected),
    ).toBe(false);
  });

  it('rejects a data: URL frame (never a legitimate renderer origin)', () => {
    expect(
      isTrustedIpcSender(
        { senderId: 7, isMainFrame: true, frameUrl: 'data:text/html,<h1>hi</h1>' },
        expected,
      ),
    ).toBe(false);
  });
});

// Mirrors ipc.ts `register()`'s `this.handle(IPC_CHANNELS.x, xInputSchema, ...)` /
// `this.handleMutation(IPC_CHANNELS.x, xInputSchema, ...)` calls exactly. teamsEvent, turnsPort and
// tasksUpdated, reasoningEvent, fileEditEvent and runtimeStatusEvent are push-only
// (webContents.send / MessagePort transfer). The update action channels are authenticated
// ipcMain.on messages in index.ts. None are bound to an ipcMain.handle envelope schema, so they are
// deliberately excluded and asserted absent below.
const CHANNEL_INPUT_SCHEMAS: Record<string, z.ZodType> = {
  [IPC_CHANNELS.graphsRender]: graphRenderInputSchema,
  [IPC_CHANNELS.graphsGet]: graphGetInputSchema,
  [IPC_CHANNELS.graphsSources]: graphSourcesInputSchema,
  [IPC_CHANNELS.graphsSourceCheck]: graphSourceCheckInputSchema,
  [IPC_CHANNELS.graphsMissionReview]: graphSourceCheckInputSchema,
  [IPC_CHANNELS.graphsMissionStart]: graphMissionStartInputSchema,
  [IPC_CHANNELS.graphsMissionResumeIntegration]: graphMissionResumeInputSchema,
  [IPC_CHANNELS.graphsMissionResumeStep]: graphMissionResumeInputSchema,
  [IPC_CHANNELS.graphsWorkspaceReview]: graphMissionResumeInputSchema,
  [IPC_CHANNELS.graphsRequestUpdate]: graphMissionUpdateInputSchema,
  [IPC_CHANNELS.graphsReviewUpdate]: graphMissionUpdateInputSchema,
  [IPC_CHANNELS.graphsAgreeUpdate]: graphMissionUpdateAgreementSchema,
  [IPC_CHANNELS.graphsSourcePreview]: graphSourcePreviewInputSchema,
  [IPC_CHANNELS.graphsGeneration]: graphGetInputSchema,
  [IPC_CHANNELS.graphsHistory]: graphHistoryInputSchema,
  [IPC_CHANNELS.graphsCompare]: graphCompareInputSchema,
  [IPC_CHANNELS.graphsCancel]: graphCancelInputSchema,
  [IPC_CHANNELS.graphsRelease]: graphReleaseInputSchema,
  [IPC_CHANNELS.appGetInfo]: emptyPayloadSchema,
  [IPC_CHANNELS.runtimeFailureDiagnosticGet]: runtimeFailureDiagnosticQuerySchema,
  [IPC_CHANNELS.settingsGetRuntime]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsRefreshRuntimeDetection]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetRuntime]: runtimeSetInputSchema,
  [IPC_CHANNELS.settingsSetModel]: runtimeModelSetInputSchema,
  [IPC_CHANNELS.settingsSetEffort]: runtimeEffortSetInputSchema,
  [IPC_CHANNELS.settingsProposalsGet]: taskIdPayloadSchema,
  [IPC_CHANNELS.settingsProposalsDecide]: settingsProposalDecisionSchema,
  [IPC_CHANNELS.settingsProposalsDismiss]: settingsProposalDismissSchema,
  [IPC_CHANNELS.skillsList]: skillCatalogRequestSchema,
  [IPC_CHANNELS.skillsGetDraftSelection]: taskIdPayloadSchema,
  [IPC_CHANNELS.skillsSetDraftSelection]: taskSkillSelectionInputSchema,
  [IPC_CHANNELS.skillsImportFolder]: emptyPayloadSchema,
  [IPC_CHANNELS.skillsRemoveCreated]: createdSkillMutationInputSchema,
  [IPC_CHANNELS.skillsSetCreatedEnabled]: createdSkillEnabledInputSchema,
  [IPC_CHANNELS.skillsSetActivationPolicy]: skillActivationPolicyInputSchema,
  [IPC_CHANNELS.skillsExportCreated]: skillExportInputSchema,
  [IPC_CHANNELS.filesList]: taskIdPayloadSchema,
  [IPC_CHANNELS.filesPick]: taskIdPayloadSchema,
  [IPC_CHANNELS.filesOpen]: filePathPayloadSchema,
  [IPC_CHANNELS.filesRecover]: filePathPayloadSchema,
  [IPC_CHANNELS.filesSave]: fileSaveInputSchema,
  [IPC_CHANNELS.imagesList]: taskIdPayloadSchema,
  [IPC_CHANNELS.imagesListShown]: taskIdPayloadSchema,
  [IPC_CHANNELS.imagesReadShown]: shownImageRefSchema,
  [IPC_CHANNELS.imagesRead]: generatedImageRefSchema,
  [IPC_CHANNELS.attachmentsCapability]: taskIdPayloadSchema,
  [IPC_CHANNELS.attachmentsDrop]: imageAttachmentDropInputSchema,
  [IPC_CHANNELS.attachmentsPick]: taskIdPayloadSchema,
  [IPC_CHANNELS.attachmentsPaste]: taskIdPayloadSchema,
  [IPC_CHANNELS.attachmentsListDraft]: taskIdPayloadSchema,
  [IPC_CHANNELS.attachmentsPreview]: imageAttachmentPreviewInputSchema,
  [IPC_CHANNELS.attachmentsReadMessage]: imageAttachmentPreviewInputSchema,
  [IPC_CHANNELS.attachmentsRemove]: imageAttachmentRemoveInputSchema,
  [IPC_CHANNELS.settingsSetCodexEffort]: runtimeCodexEffortSetInputSchema,
  [IPC_CHANNELS.modelsCatalogQuery]: modelCatalogQueryInputSchema,
  [IPC_CHANNELS.modelsSetSelection]: modelCatalogSelectionSetInputSchema,
  [IPC_CHANNELS.providersListConnections]: emptyPayloadSchema,
  [IPC_CHANNELS.providersListProfiles]: emptyPayloadSchema,
  [IPC_CHANNELS.providersCreateOpenAIConnection]: openAIConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateOpenRouterConnection]: openRouterConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateOrcaRouterConnection]: orcaRouterConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateAnthropicConnection]: anthropicConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateGeminiConnection]: geminiConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateXAIConnection]: xAIConnectionCreateInputSchema,
  [IPC_CHANNELS.providersCreateProfileConnection]: providerProfileConnectionCreateInputSchema,
  [IPC_CHANNELS.providersVerifyConnection]: z.object({ connectionId: connectionIdSchema }).strict(),
  [IPC_CHANNELS.providersLowerRateLimits]: providerConnectionRateLimitLowerInputSchema,
  [IPC_CHANNELS.providersSetAutomaticModelRelease]: providerConnectionModelReleaseUpdateInputSchema,
  [IPC_CHANNELS.permissionsGet]: taskIdPayloadSchema,
  [IPC_CHANNELS.permissionsReviewProjectRules]: taskIdPayloadSchema,
  [IPC_CHANNELS.permissionsSet]: permissionSetInputSchema,
  [IPC_CHANNELS.approvalsListPending]: taskIdPayloadSchema,
  [IPC_CHANNELS.approvalsListRecent]: taskIdPayloadSchema,
  [IPC_CHANNELS.approvalsResolve]: approvalResolveInputSchema,
  [IPC_CHANNELS.commandsList]: taskIdPayloadSchema,
  [IPC_CHANNELS.commandsOutputPage]: commandOutputPageInputSchema,
  [IPC_CHANNELS.commandsOutputTail]: commandOutputTailInputSchema,
  [IPC_CHANNELS.commandsStopTask]: taskIdPayloadSchema,
  [IPC_CHANNELS.tasksList]: emptyPayloadSchema,
  [IPC_CHANNELS.tasksCreate]: taskCreateInputSchema,
  [IPC_CHANNELS.tasksMessages]: taskIdPayloadSchema,
  [IPC_CHANNELS.tasksRename]: taskRenameInputSchema,
  [IPC_CHANNELS.tasksSetPinned]: taskPinnedInputSchema,
  [IPC_CHANNELS.tasksSetArchived]: taskArchivedInputSchema,
  [IPC_CHANNELS.tasksRunningWork]: taskIdPayloadSchema,
  [IPC_CHANNELS.tasksSetGoal]: taskGoalInputSchema,
  [IPC_CHANNELS.goalsStart]: goalStartInputSchema,
  [IPC_CHANNELS.goalsPause]: goalControlInputSchema,
  [IPC_CHANNELS.goalsResume]: goalResumeInputSchema,
  [IPC_CHANNELS.goalsClear]: goalControlInputSchema,
  [IPC_CHANNELS.tasksGetDraft]: taskIdPayloadSchema,
  [IPC_CHANNELS.tasksSetDraft]: taskDraftInputSchema,
  [IPC_CHANNELS.projectsList]: emptyPayloadSchema,
  [IPC_CHANNELS.projectsPickFolders]: emptyPayloadSchema,
  [IPC_CHANNELS.projectsFoldersList]: projectFoldersListInputSchema,
  [IPC_CHANNELS.projectsFoldersReplace]: projectFoldersReplaceInputSchema,
  [IPC_CHANNELS.projectsGet]: projectGetInputSchema,
  [IPC_CHANNELS.projectsSetInstruction]: projectInstructionSetInputSchema,
  [IPC_CHANNELS.projectsListContextManifests]: projectContextManifestsListInputSchema,
  [IPC_CHANNELS.projectsGetContextManifest]: projectContextManifestGetInputSchema,
  [IPC_CHANNELS.projectsReferencesList]: projectReferencesListInputSchema,
  [IPC_CHANNELS.projectsReferencesPick]: projectReferencePickInputSchema,
  [IPC_CHANNELS.projectsReferencesAdd]: projectReferenceAddInputSchema,
  [IPC_CHANNELS.projectsReferencesUpdate]: projectReferenceUpdateInputSchema,
  [IPC_CHANNELS.projectsReferencesRemove]: projectReferenceRemoveInputSchema,
  [IPC_CHANNELS.projectsMemoriesList]: projectMemoriesListInputSchema,
  [IPC_CHANNELS.projectsMemoriesCreate]: projectMemoryCreateInputSchema,
  [IPC_CHANNELS.projectsMemoriesUpdate]: projectMemoryUpdateInputSchema,
  [IPC_CHANNELS.projectsCreate]: projectCreateInputSchema,
  [IPC_CHANNELS.projectsUpdate]: projectUpdateInputSchema,
  [IPC_CHANNELS.projectsAssignTask]: projectAssignTaskInputSchema,
  [IPC_CHANNELS.projectsUnassignTask]: projectUnassignTaskInputSchema,
  [IPC_CHANNELS.teamsPromote]: taskIdPayloadSchema,
  [IPC_CHANNELS.teamsGet]: taskIdPayloadSchema,
  [IPC_CHANNELS.teamsUpdatePolicy]: teamPolicyUpdateInputSchema,
  [IPC_CHANNELS.teamsHireWorker]: teamHireWorkerInputSchema,
  [IPC_CHANNELS.teamsResumeMission]: teamResumeMissionInputSchema,
  [IPC_CHANNELS.teamsResumeExecution]: teamResumeExecutionInputSchema,
  [IPC_CHANNELS.teamsResumeExecutionIntegration]: teamResumeExecutionIntegrationInputSchema,
  [IPC_CHANNELS.teamsContinuePastLimit]: teamContinuePastLimitInputSchema,
  [IPC_CHANNELS.teamsEndAtLimit]: teamEndAtLimitInputSchema,
  [IPC_CHANNELS.teamsSwitchLimitRule]: teamSwitchLimitRuleInputSchema,
  [IPC_CHANNELS.teamsListRetainedWorktrees]: teamRetainedWorktreeListInputSchema,
  [IPC_CHANNELS.teamsInspectRetainedWorktree]: teamRetainedWorktreeRefSchema,
  [IPC_CHANNELS.teamsOpenRetainedWorktree]: teamRetainedWorktreeRefSchema,
  [IPC_CHANNELS.teamsDiscardRetainedWorktree]: teamRetainedWorktreeRefSchema,
  [IPC_CHANNELS.teamsSend]: teamSendMessageInputSchema,
  [IPC_CHANNELS.teamsStopWorker]: teamWorkerRefSchema,
  [IPC_CHANNELS.teamsStopAll]: taskIdPayloadSchema,
  [IPC_CHANNELS.teamsAutoContinueGet]: taskIdPayloadSchema,
  [IPC_CHANNELS.teamsAutoContinueControl]: teamAutoContinueControlInputSchema,
  [IPC_CHANNELS.teamsSubscribe]: teamSubscriptionInputSchema,
  [IPC_CHANNELS.teamsUnsubscribe]: teamSubscriptionInputSchema,
  [IPC_CHANNELS.teamsGetCanvasView]: taskIdPayloadSchema,
  [IPC_CHANNELS.teamsSaveCanvasView]: canvasViewSaveInputSchema,
  [IPC_CHANNELS.workspaceGet]: taskIdPayloadSchema,
  [IPC_CHANNELS.workspaceGetEffective]: taskIdPayloadSchema,
  [IPC_CHANNELS.workspaceSelect]: taskIdPayloadSchema,
  [IPC_CHANNELS.settingsGetTeamModelResearch]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamModelResearch]: teamModelResearchSettingsSetInputSchema,
  [IPC_CHANNELS.settingsGetTeamConcurrency]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamConcurrency]: teamConcurrencySettingsSetInputSchema,
  [IPC_CHANNELS.settingsGetTeamModelSelectionGuidance]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamModelSelectionGuidance]: teamModelSelectionGuidanceSetInputSchema,
  [IPC_CHANNELS.settingsGetTeamUsageMode]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamUsageMode]: teamUsageModeStateSchema,
  [IPC_CHANNELS.settingsGetTeamAutoContinue]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamAutoContinue]: teamAutoContinueSettingSchema,
  [IPC_CHANNELS.settingsGetSprintCoderPrePrompt]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetSprintCoderPrePrompt]: sprintCoderPrePromptSetInputSchema,
  [IPC_CHANNELS.settingsGetAssistantPreferences]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetAssistantPreferences]: assistantPreferencesSetInputSchema,
  [IPC_CHANNELS.settingsGetTeamModelSettings]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetTeamModelRestriction]: teamModelRestrictionSetInputSchema,
  [IPC_CHANNELS.settingsGetDefaultTeamPolicy]: emptyPayloadSchema,
  [IPC_CHANNELS.settingsSetDefaultTeamPolicy]: teamPolicySchema,
  [IPC_CHANNELS.providersSetWebSearchEndpoint]:
    providerConnectionWebSearchEndpointUpdateInputSchema,
  [IPC_CHANNELS.webSearchEligibility]: webSearchEligibilityInputSchema,
  [IPC_CHANNELS.webSearchStart]: webSearchStartSchema,
  [IPC_CHANNELS.webSearchCancel]: webSearchCancelSchema,
  [IPC_CHANNELS.webSearchHistory]: taskIdPayloadSchema,
  [IPC_CHANNELS.modelSupplementStart]: modelSupplementStartSchema,
  [IPC_CHANNELS.modelSupplementCancel]: modelSupplementCancelSchema,
  [IPC_CHANNELS.modelSupplementHistory]: taskIdPayloadSchema,
  [IPC_CHANNELS.unstartedTask]: unstartedTaskSchema,
  [IPC_CHANNELS.contextPreview]: contextPreviewInputSchema,
  [IPC_CHANNELS.turnsStart]: turnStartInputSchema,
  [IPC_CHANNELS.turnsQueue]: turnQueueInputSchema,
  [IPC_CHANNELS.turnsSteer]: turnSteerInputSchema,
  [IPC_CHANNELS.turnsStopAndSend]: turnStopAndSendInputSchema,
  [IPC_CHANNELS.turnsCancel]: turnCancelInputSchema,
  [IPC_CHANNELS.turnsSnapshot]: taskIdPayloadSchema,
  [IPC_CHANNELS.turnsReadPersistentHistory]: taskIdPayloadSchema,
  [IPC_CHANNELS.turnsListModelComparisons]: taskIdPayloadSchema,
  [IPC_CHANNELS.turnsSubscribe]: turnSubscriptionInputSchema,
};
// Channels owned directly by Main or sent from Main to Renderer do not pass through IpcRouter's
// command-envelope parser, so they are intentionally outside the adversarial input-schema table.
const NON_ROUTER_CHANNELS = new Set<string>([
  IPC_CHANNELS.graphsSourceStatus,
  IPC_CHANNELS.graphsUpdated,
  IPC_CHANNELS.graphsGenerationUpdated,
  IPC_CHANNELS.tasksUpdated,
  IPC_CHANNELS.teamsEvent,
  IPC_CHANNELS.teamsAutoContinueChanged,
  IPC_CHANNELS.turnsPort,
  IPC_CHANNELS.contextInputEvent,
  IPC_CHANNELS.reasoningEvent,
  IPC_CHANNELS.fileEditEvent,
  IPC_CHANNELS.runtimeStatusEvent,
  IPC_CHANNELS.updateHealthEvent,
  IPC_CHANNELS.updateInstallStateEvent,
  IPC_CHANNELS.settingsProposalsUpdated,
  IPC_CHANNELS.settingsProposalsCleared,
  IPC_CHANNELS.updateGetInstallState,
  IPC_CHANNELS.updateRestartToInstall,
  IPC_CHANNELS.updateCheckNow,
  IPC_CHANNELS.updateOpenManual,
  IPC_CHANNELS.updateOpenLog,
  IPC_CHANNELS.desktopControlActivityEvent,
  IPC_CHANNELS.desktopControlGetPermissions,
  IPC_CHANNELS.desktopControlOpenPermissionSettings,
]);

describe('IPC channel registry stays in sync with the adversarial fuzz table', () => {
  it('covers every IPC_CHANNELS entry exactly once, split between router and non-router channels', () => {
    const allChannels = new Set(Object.values(IPC_CHANNELS));
    const handled = new Set(Object.keys(CHANNEL_INPUT_SCHEMAS));
    for (const channel of allChannels) {
      const isHandled = handled.has(channel);
      const isNonRouter = NON_ROUTER_CHANNELS.has(channel);
      expect(isHandled !== isNonRouter).toBe(true);
    }
    expect(handled.size + NON_ROUTER_CHANNELS.size).toBe(allChannels.size);
  });
});

describe('every registered IPC channel rejects adversarial envelopes', () => {
  const channels = Object.entries(CHANNEL_INPUT_SCHEMAS);

  it.each(channels)(
    'parses a well-formed minimal envelope shape check for %s (schema is invocable)',
    (_channel, schema) => {
      // Not every schema accepts `{}` — this just proves `commandEnvelopeSchema` composes with
      // each registered schema without throwing during construction (a broken schema composition
      // would throw here, before any adversarial input is even tried).
      expect(() => commandEnvelopeSchema(schema)).not.toThrow();
    },
  );

  it.each(channels)(
    'rejects a prototype-pollution-shaped envelope for %s without polluting Object.prototype',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);
      // Simulates the real IPC wire shape: JSON.parse gives "__proto__"/"constructor" as ordinary
      // own-enumerable string keys (never the special object-literal prototype setter), which is
      // exactly what a hostile renderer or a compromised preload would actually transmit.
      const hostile = JSON.parse(
        JSON.stringify({
          requestId: 'r1',
          operationId: 'o1',
          taskId: 'polluted-task',
          payload: {
            __proto__: { polluted: true },
            constructor: { prototype: { polluted: true } },
          },
        }),
      ) as unknown;

      const result = envelopeSchema.safeParse(hostile);
      expect(result.success).toBe(false);
      expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    },
  );

  it.each(channels)(
    'rejects an oversized requestId/operationId for %s (envelope-level bound applies to every channel)',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);
      const oversized = 'x'.repeat(1_000_000);

      expect(
        envelopeSchema.safeParse({ requestId: oversized, operationId: 'o1', payload: {} }).success,
      ).toBe(false);
      expect(
        envelopeSchema.safeParse({ requestId: 'r1', operationId: oversized, payload: {} }).success,
      ).toBe(false);
    },
  );

  it.each(channels)(
    'rejects wrong-typed envelope fields for %s (number/array/null instead of string/object)',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);

      expect(
        envelopeSchema.safeParse({ requestId: 12345, operationId: 'o1', payload: {} }).success,
      ).toBe(false);
      expect(
        envelopeSchema.safeParse({ requestId: 'r1', operationId: ['array'], payload: {} }).success,
      ).toBe(false);
      expect(
        envelopeSchema.safeParse({ requestId: 'r1', operationId: 'o1', payload: null }).success,
      ).toBe(false);
      expect(
        envelopeSchema.safeParse({ requestId: 'r1', operationId: 'o1', payload: 'a string' })
          .success,
      ).toBe(false);
      expect(
        envelopeSchema.safeParse({ requestId: 'r1', operationId: 'o1', payload: [1, 2, 3] })
          .success,
      ).toBe(false);
    },
  );

  it.each(channels)(
    'rejects a completely missing payload/envelope for %s rather than crashing',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);

      for (const garbage of [undefined, null, 'a string', 42, [], true, () => undefined]) {
        expect(() => envelopeSchema.safeParse(garbage)).not.toThrow();
        expect(envelopeSchema.safeParse(garbage).success).toBe(false);
      }
    },
  );

  it.each(channels)(
    'never throws synchronously for %s on a deeply nested or cyclic-looking adversarial payload',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);
      let deep: unknown = 'leaf';
      for (let index = 0; index < 2_000; index += 1) deep = { nested: deep };
      const throwingGetterPayload = {};
      Object.defineProperty(throwingGetterPayload, 'boom', {
        enumerable: true,
        get(): never {
          throw new Error('adversarial getter');
        },
      });

      expect(() =>
        envelopeSchema.safeParse({ requestId: 'r1', operationId: 'o1', payload: deep }),
      ).not.toThrow();
      // A throwing getter on the payload is allowed to surface as a thrown error (zod must read
      // the property to validate it) — the contract here is only that the envelope schema itself
      // does not corrupt state or hang; callers (ipc.ts's `handle`) already wrap the whole parse in
      // try/catch and convert any thrown error into a typed PublicError.
      expect(() =>
        envelopeSchema.safeParse({
          requestId: 'r1',
          operationId: 'o1',
          payload: throwingGetterPayload,
        }),
      ).not.toThrow(RangeError);
    },
  );

  it.each(channels)(
    'rejects an extra unrecognized top-level envelope key for %s (strict envelope)',
    (_channel, schema) => {
      const envelopeSchema = commandEnvelopeSchema(schema);
      expect(
        envelopeSchema.safeParse({
          requestId: 'r1',
          operationId: 'o1',
          payload: {},
          extraHostileField: 'smuggled',
        }).success,
      ).toBe(false);
    },
  );
});

describe('taskId cross-check adversarial cases (mirrors ipc.ts handle() hasTaskId guard)', () => {
  it('a taskId-bearing payload schema rejects a payload/envelope taskId mismatch at the payload level already via its own field validation', () => {
    // hasTaskId()/the envelope.taskId !== envelope.payload.taskId check in ipc.ts's `handle()`
    // is exercised end-to-end by the app's e2e suite (needs a live IpcRouter+BrowserWindow); this
    // asserts the schema-level precondition it depends on: payload.taskId is always the strict
    // idSchema, so it cannot be smuggled as an object, array, or oversized string either.
    const envelopeSchema = commandEnvelopeSchema(taskIdPayloadSchema);
    expect(
      envelopeSchema.safeParse({
        requestId: 'r1',
        operationId: 'o1',
        taskId: 'task-a',
        payload: { taskId: { nested: 'task-b' } },
      }).success,
    ).toBe(false);
  });
});

describe('clampCodexEffort (issue #6)', () => {
  // The valid reasoning levels are per-model and published by the CLI in models_cache.json, and
  // Codex does NOT degrade gracefully — an unsupported level makes the API answer 400 and
  // `codex exec` exit 1, killing the whole turn. So a stored level has to be narrowed to the
  // selected model's advertised set before it can ever reach the CLI.
  const models = [
    { id: 'auto', displayName: 'Auto', description: '' },
    {
      id: 'gpt-5.6-sol',
      displayName: 'GPT-5.6-Sol',
      description: '',
      defaultEffort: 'low',
      efforts: [
        { id: 'low', description: '' },
        { id: 'high', description: '' },
        { id: 'ultra', description: '' },
      ],
    },
    {
      id: 'gpt-5.5',
      displayName: 'GPT-5.5',
      description: '',
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: '' },
        { id: 'medium', description: '' },
        { id: 'high', description: '' },
      ],
    },
    { id: 'no-levels', displayName: 'No Levels', description: '' },
  ];

  it('keeps a level the selected model advertises', () => {
    expect(clampCodexEffort('ultra', models, 'gpt-5.6-sol')).toBe('ultra');
    expect(clampCodexEffort('medium', models, 'gpt-5.5')).toBe('medium');
  });

  it("falls back to the model's own default when the stored level is unsupported", () => {
    // The real regression this guards: raise effort to `ultra` on Sol, switch to GPT-5.5, send.
    // Passing `ultra` through would fail the turn outright.
    expect(clampCodexEffort('ultra', models, 'gpt-5.5')).toBe('medium');
  });

  it('sends no override for the auto sentinel', () => {
    // The CLI picks the concrete model itself, so there is no advertised set to validate against
    // and its own per-model default is the right thing to leave in place.
    expect(clampCodexEffort('ultra', models, 'auto')).toBe('');
  });

  it('sends no override for a model that publishes no levels, or an unknown model', () => {
    expect(clampCodexEffort('high', models, 'no-levels')).toBe('');
    expect(clampCodexEffort('high', models, 'never-heard-of-it')).toBe('');
    expect(clampCodexEffort('high', [], 'gpt-5.5')).toBe('');
  });

  it('passes an empty stored level straight through', () => {
    expect(clampCodexEffort('', models, 'gpt-5.6-sol')).toBe('');
  });
});

describe('empty Ollama tool-round recovery', () => {
  const error = {
    category: 'provider_unavailable' as const,
    message: 'empty',
    retryable: true,
    retryAfterMs: null,
    providerCode: 'empty_response',
  };
  const input = {
    providerId: 'ollama',
    error,
    ordinal: 1,
    retries: 0,
    hasTools: true,
    hasImages: false,
    toolCallCount: 0,
    outputLength: 0,
    canceled: false,
  };
  it('allows only two text-only empty-round retries', () => {
    expect(shouldRetryEmptyOllamaToolRound(input)).toBe(true);
    expect(shouldRetryEmptyOllamaToolRound({ ...input, retries: 1 })).toBe(true);
    expect(shouldRetryEmptyOllamaToolRound({ ...input, retries: 2 })).toBe(false);
  });
  it.each([
    { providerId: 'openai' },
    { ordinal: 32 },
    { hasTools: false },
    { hasImages: true },
    { toolCallCount: 1 },
    { outputLength: 1 },
    { canceled: true },
    { error: { ...error, retryable: false } },
    { error: { ...error, providerCode: 'output_token_limit' } },
  ])('does not replay a non-eligible or potentially consumed round', (change) => {
    expect(shouldRetryEmptyOllamaToolRound({ ...input, ...change })).toBe(false);
  });
});

describe('Ollama empty-round integration', () => {
  const failures = [
    'none',
    'record-waiting',
    'publish-waiting',
    'record-generating',
    'publish-generating',
    'append',
    'complete',
  ] as const;
  const offered = {
    providerId: 'localai',
    emptyRounds: 0,
    completes: true,
    partial: false,
    images: false,
    teamTurn: true,
    offer: 'explicit',
  } as const;
  it.each<{
    providerId: string;
    emptyRounds: number;
    calls: number;
    completes: boolean;
    partial: boolean | 'whitespace';
    images: boolean;
    teamTurn?: boolean;
    offer?: 'explicit' | 'auto';
    teamCall?: number;
    failure?: (typeof failures)[number];
  }>([
    ...failures.map((failure) => ({
      providerId: 'ollama',
      emptyRounds: 0,
      calls: 2,
      completes: true,
      partial: false,
      images: false,
      failure,
    })),
    { ...offered, calls: 1 },
    { ...offered, calls: 2 },
    { ...offered, calls: 2, offer: 'auto', teamCall: 1 },
    { ...offered, calls: 3, teamCall: 2 },
    {
      providerId: 'ollama',
      emptyRounds: 1,
      calls: 3,
      completes: true,
      partial: false,
      images: false,
      teamTurn: true,
    },
    {
      providerId: 'ollama',
      emptyRounds: 1,
      calls: 3,
      completes: true,
      partial: 'whitespace',
      images: false,
    },
    {
      providerId: 'ollama',
      emptyRounds: 1,
      calls: 3,
      completes: true,
      partial: false,
      images: false,
    },
    {
      providerId: 'ollama',
      emptyRounds: 3,
      calls: 4,
      completes: false,
      partial: false,
      images: false,
    },
    {
      providerId: 'other',
      emptyRounds: 1,
      calls: 2,
      completes: false,
      partial: false,
      images: false,
    },
    {
      providerId: 'ollama',
      emptyRounds: 1,
      calls: 2,
      completes: false,
      partial: true,
      images: false,
    },
    {
      providerId: 'ollama',
      emptyRounds: 1,
      calls: 2,
      completes: false,
      partial: false,
      images: true,
    },
  ])(
    'bounds recovery without repeating prior tools: $providerId / empty=$emptyRounds / partial=$partial / images=$images / team=$teamTurn / offer=$offer / teamCall=$teamCall / calls=$calls / fault=$failure',
    async ({
      providerId,
      emptyRounds,
      calls,
      completes,
      partial,
      images,
      teamTurn = false,
      offer,
      teamCall,
      failure,
    }) => {
      const taskId = 'empty-recovery-task';
      const progress: TurnProgress[] = [];
      let injected = false;
      const inject = (at: string) => {
        if (failure !== at || injected) return;
        injected = true;
        throw new Error('one-shot fault');
      };
      const appendDelta = vi.fn((_task: string, _turn: string, _message: string, text: string) => {
        inject('append');
        return { type: 'message.delta', text };
      });
      const turnId = 'empty-recovery-turn';
      const connection = {
        id: 'empty-recovery-connection',
        providerId,
        runtimeKind: 'openai_compatible',
        displayName: 'Recovery fixture',
        enabled: true,
        secretReference: null,
        verification: {
          status: 'verified',
          verifiedAt: new Date(0).toISOString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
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
      let ordinal = 0;
      let comparison: unknown;
      let firstReport: ModelReport | undefined;
      const execute = vi.fn(
        (
          _connection: unknown,
          _request: unknown,
          _signal: unknown,
          _budget: unknown,
          startReport?: () => ModelReport,
        ) => {
          const current = ++ordinal;
          const report = startReport?.();
          if (current === 1) {
            firstReport = report;
            report?.report('alias');
          } else firstReport?.report('late');

          return (async function* () {
            const teamEvent = {
              type: 'tool_call' as const,
              callId: 'team-status',
              name: 'team_get_status',
              input: {},
            };
            // Exercise both possible orderings of usage and the Team call.
            if (teamCall === 1 && current === 1) yield teamEvent;
            if (current < calls || !partial)
              yield {
                type: 'usage' as const,
                usage: {
                  inputTokens: current,
                  outputTokens: 1,
                  cacheReadTokens: null,
                  cacheWriteTokens: null,
                  reasoningTokens: null,
                  providerCost: null,
                  source: 'provider_api',
                  inputMeasurement: {
                    inputTokens: current,
                    modelMatches: true,
                    effectiveLimit: 32768,
                  },
                },
              };
            if (current === teamCall) {
              if (current !== 1) yield teamEvent;
              yield { type: 'completed' as const, stopReason: 'tool_calls' };
              return;
            }
            if (current === 1 && calls > 1) {
              yield {
                type: 'tool_call' as const,
                callId: 'read-once',
                name: 'read_file',
                input: { path: 'notes.txt' },
              };
              yield { type: 'completed' as const, stopReason: 'tool_calls' };
              return;
            }
            if (emptyRounds > 0 && current <= emptyRounds + 1) {
              if (partial)
                yield {
                  type: 'output_delta' as const,
                  text: partial === 'whitespace' ? ' \n\t' : 'partial',
                };
              yield {
                type: 'error' as const,
                error: {
                  category: 'provider_unavailable' as const,
                  message: 'empty',
                  retryable: true,
                  retryAfterMs: null,
                  providerCode: 'empty_response',
                },
              };
              return;
            }
            yield { type: 'output_delta' as const, text: 'done' };
            yield { type: 'completed' as const, stopReason: 'stop' };
          })();
        },
      );
      const dispatch = vi.fn().mockResolvedValue({
        rootId: 'root-1',
        path: 'notes.txt',
        content: 'first\nsecond',
        revision: { version: 1, tokenId: 'read-reference' },
        truncated: false,
      });
      const send = vi.fn();
      const complete = vi.fn(async (...args: unknown[]) => {
        inject('complete');
        const read = args[7];
        if (typeof read === 'function') comparison = read();
        const publish = args[6];
        if (typeof publish === 'function') publish();
      });
      const fail = vi.fn().mockResolvedValue(undefined);
      const executionRuntime = { execute, cancel: vi.fn() };
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        modelComparisonGeneration: 0,
        resolvedModelByTurn: new Map([[turnId, 'previous']]),
        resolvedProviderByTurn: new Map(),
        compatibleRuntime: executionRuntime,
        canceledRuntimeTurns: new Set(),
        turnRuntimes: new Map([[turnId, 'provider']]),
        providerAbortByTurn: new Map(),
        providerExecutionIdByTurn: new Map(),
        turnMessageIds: new Map(),
        managedWorkerTurn: new Map(),
        managedWorkerCall: new Map(),
        providerVerification: {
          requireVerifiedForExecution: vi.fn().mockResolvedValue(connection),
        },
        window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } },
        providerRegistry: { resolve: () => executionRuntime },
        acknowledgeRuntimeContext: vi.fn(),
        modelCatalog: { revision: 1, find: () => ({ toolCalling: { value: true } }) },
        permissionBroker: {
          evaluate: () => ({
            decision: 'allow',
            reason: 'test',
            policyEpoch: 1,
            evaluationTrace: [],
            permit: { id: 'test' },
          }),
          revalidate: () => ({ valid: true, reason: 'test' }),
        },
        persistence: {
          getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
          getProviderConnection: () => connection,
          getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
          getActiveTurnId: () => turnId,
          readTurnWorkspaceSetForTask: () => null,
          changeStage: vi.fn(() => ({ type: 'stage.changed' })),
          recordTurnProgress: (_task: string, _turn: string, value: TurnProgress) => {
            progress.push(value);
            inject(`record-${value.phase}`);
            return { type: 'turn.progress', taskId, turnId, seq: progress.length, progress: value };
          },
          appendDelta,
          recordWorkspaceReadVerification: vi.fn(),
        },
        mailbox: { run: async (_id: string, action: () => unknown) => action() },
        publish: vi.fn((event: TurnEvent) => {
          if (event.type === 'turn.progress') inject(`publish-${event.progress.phase}`);
        }),
        finishAndAdvance: vi.fn(),
        ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
        prepareContext: () => ({
          fragments: [
            {
              id: 'current',
              taskId,
              source: 'history',
              trust: 'user',
              tokenEstimate: 1,
              content: 'read notes',
              createdAt: new Date(0).toISOString(),
              messageId: 'message-recovery',
            },
          ],
          projectItems: [],
          projectSnapshotDigest: null,
        }),
        prepareProviderTurnImageAttachments: () =>
          images
            ? {
                binding: { kind: 'provider_inline' },
                inlineImages: [{ mimeType: 'image/png', base64: 'YQ==' }],
                auditImages: [
                  { id: 'image-1', mimeType: 'image/png', byteLength: 1, sha256: 'a'.repeat(64) },
                ],
                manifestDigest: 'b'.repeat(64),
                byteCount: 1,
              }
            : undefined,
        providerImageAttachmentStillValid: vi.fn().mockResolvedValue(true),
        providerEgressTrustForConnection: () => 'trusted-local',
        managedCodingHarness: {
          broker: { dispatch },
          startTurn: () => ({
            digest: 'a'.repeat(64),
            providerId,
            entries: [
              ...(teamTurn
                ? [
                    {
                      providerName: 'team_get_status',
                      inputSchema: { type: 'object', properties: {} },
                    },
                  ]
                : []),
              {
                providerName: 'read_file',
                inputSchema: {
                  type: 'object',
                  properties: { path: { type: 'string' } },
                  required: ['path'],
                  additionalProperties: false,
                },
              },
            ],
          }),
          finishTurn: vi.fn(),
        },
        teamCoordinator: { hasUnfinishedTeamWork: () => false },
        applyProviderTurnEvent: vi.fn(),
        beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
        completeProviderTeamTurn: complete,
        finishProviderFailureWithDiagnostic: fail,
        cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
      });
      const started = {
        teamTurn,
        teamUsageOffer: offer,
        turnId,
        text: 'read notes',
        skills: [],
        event: { type: 'turn.accepted', taskId, userMessage: { id: 'message-recovery' } },
        modelSelection: {
          connectionId: connection.id,
          requestedProvider: providerId,
          requestedModel: 'test-model',
        },
        workspaceSet: providerTestWorkspace('root-1'),
      };
      const start = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
        started: unknown,
        connectionId: string,
        teamTurn: boolean,
      ) => Promise<void>;
      let projected: ReturnType<typeof openAICompatibleChatCompletionRequest> | undefined;
      if (providerId === 'ollama' && !teamTurn && !images && !partial && completes) {
        const runtime = { execute };
        const harness = router.managedCodingHarness as { startTurn: () => unknown };
        const previewCatalog = vi.fn(harness.startTurn);
        Object.assign(harness, { previewCatalog, startTurn: vi.fn(harness.startTurn) });
        const previewTurn = vi.fn(() => ({
          ...started,
          autoSkills: [],
          currentMessageId: started.event.userMessage.id,
          context: (router.prepareContext as () => unknown)(),
        }));
        const previewRouter = Object.assign(Object.create(IpcRouter.prototype), router, {
          persistence: {
            ...(router.persistence as object),
            previewTurn,
            getActiveTurnId: () => null,
            getTaskModelSelection: () => started.modelSelection,
          },
          compatibleRuntime: runtime,
          providerRegistry: { resolve: () => runtime },
          providerProfiles: { get: () => ({ computeLocation: 'local' }) },
          skillSettings: { pinnedAutoCandidates: () => [] },
        });
        const input = contextPreviewInputSchema.parse({
          taskId,
          modelId: 'test-model',
          connectionId: connection.id,
          generation: 1,
          text: started.text,
          skills: [],
          attachmentIds: [],
          contextLimit: 8192,
          outputLimit: 99,
          separateReservation: 0,
          desiredOutput: 100,
        });
        const convert = vi.spyOn(compatibleClient, 'openAICompatibleChatCompletionRequest');
        try {
          expect(
            previewRouter.previewInitialRequest({ ...input, connectionId: 'other' }).status,
          ).toBe('unavailable');
          expect(previewTurn).not.toHaveBeenCalled();
          expect(previewRouter.previewInitialRequest(input)).toMatchObject({
            status: 'estimated',
            insufficientOutputLimit: true,
            outputSource: 'user',
          });
          expect(previewCatalog).toHaveBeenCalledOnce();
          expect(harness.startTurn).not.toHaveBeenCalled();
          expect(router.ensureProviderEndpointConsent).not.toHaveBeenCalled();
          expect(router.publish).not.toHaveBeenCalled();
          expect(execute).not.toHaveBeenCalled();
          expect(send).not.toHaveBeenCalled();
          expect(convert).toHaveBeenCalledOnce();
          projected = convert.mock.results[0]!.value;
          const revision = previewRouter.modelCatalog.revision;
          previewTurn.mockImplementationOnce(() => {
            previewRouter.modelCatalog.revision += 1;
            return {
              ...started,
              autoSkills: [],
              currentMessageId: started.event.userMessage.id,
              context: (router.prepareContext as () => unknown)(),
            };
          });
          expect(previewRouter.previewInitialRequest(input).status).toBe('unavailable');
          previewRouter.modelCatalog.revision = revision;
          previewRouter.providerProfiles.get = () => ({ computeLocation: 'cloud' });
          expect(previewRouter.previewInitialRequest(input).status).toBe('unavailable');
          const denied = Object.assign(Object.create(IpcRouter.prototype), router, {
            ensureProviderEndpointConsent: vi.fn().mockRejectedValue(new Error('denied')),
            finishAndAdvance: vi.fn(),
          });
          await start.call(denied, started, connection.id, teamTurn);
          expect(denied.finishAndAdvance).toHaveBeenCalledWith(taskId, turnId, 'failed');
          expect(execute).not.toHaveBeenCalled();
          expect(harness.startTurn).not.toHaveBeenCalled();
        } finally {
          convert.mockRestore();
        }
      }
      await start.call(router, started, connection.id, teamTurn);
      if (failure) {
        expect(injected).toBe(failure !== 'none');
        expect(router.finishAndAdvance).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(2);
        expect(dispatch).toHaveBeenCalledOnce();
        expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
          taskId,
          turnId,
          expect.any(String),
          'done',
        );
        if (failure === 'append' || failure === 'complete') {
          expect(complete).toHaveBeenCalledTimes(failure === 'append' ? 0 : 1);
          expect(fail).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ taskId, turnId, completedToolResults: 1 }),
          );
          return;
        }
        expect(router.publish).toHaveBeenCalledWith({ type: 'message.delta', text: 'done' });
      }
      expect(execute).toHaveBeenCalledTimes(calls);
      if (!teamTurn) {
        expect(progress.filter((value) => value.phase === 'waiting')).toEqual(
          Array.from({ length: calls }, (_, index) => ({ round: index + 1, phase: 'waiting' })),
        );
        if (completes) expect(progress.at(-1)).toEqual({ round: calls, phase: 'generating' });
      }
      if (projected) {
        const actual = execute.mock.calls[0]![1] as Parameters<
          typeof openAICompatibleChatCompletionRequest
        >[0];
        expect(openAICompatibleChatCompletionRequest(actual, providerId)).toEqual(projected);
      }
      const first = execute.mock.calls[0]?.[1] as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(
        first.messages.some(
          ({ role, content }) => role === 'system' && content === SKILL_REQUEST_GUIDANCE,
        ),
      ).toBe(!teamTurn || !!offer);
      expect(dispatch).toHaveBeenCalledTimes(offer ? calls - 1 : 1);
      expect(complete).toHaveBeenCalledTimes(completes ? 1 : 0);
      if (completes && (!teamTurn || offer) && !teamCall) {
        expect(comparison).toEqual({
          taskId,
          turnId,
          connectionId: connection.id,
          providerId,
          selected: 'test-model',
          reported: calls === 1 ? 'alias' : null,
        });
        expect(router.resolvedModelByTurn).toEqual(new Map());
      } else expect(comparison).toBeUndefined();
      const notifications = send.mock.calls
        .filter(([channel]) => channel === IPC_CHANNELS.contextInputEvent)
        .map(([, value]) => value);
      expect(notifications.filter((e) => e.type === 'start')).toHaveLength(
        teamTurn && !offer ? 0 : (teamCall ?? calls),
      );
      expect(notifications.filter((e) => e.type === 'complete')).toEqual(
        completes && (!teamTurn || !!offer) && !teamCall && !partial
          ? [
              {
                type: 'complete',
                taskId,
                turnId,
                sequence: calls,
                generation: 1,
                inputTokens: calls,
                effectiveLimit: 32768,
                report: null,
              },
            ]
          : [],
      );
      if (completes) {
        const billing = complete.mock.calls[0]?.[5];
        expect(billing).not.toHaveProperty('inputMeasurement');
        expect(billing).toMatchObject({ inputTokens: partial ? 3 : (calls * (calls + 1)) / 2 });
      }
      expect(fail).toHaveBeenCalledTimes(completes ? 0 : 1);
      if (teamCall) {
        const next = 'after-team';
        router.turnRuntimes = new Map([[next, 'provider']]);
        await start.call(router, { ...started, turnId: next }, connection.id, true);
        expect(send).toHaveBeenCalledWith(
          IPC_CHANNELS.contextInputEvent,
          expect.objectContaining({
            type: 'complete',
            turnId: next,
            sequence: 1,
            inputTokens: calls + 1,
            effectiveLimit: 32768,
          }),
        );
      }
      if (completes && emptyRounds > 0) {
        const last = execute.mock.calls.at(-1)?.[1] as {
          messages: Array<{ role: string; content: string; toolCallId?: string }>;
        };
        expect(last.messages.filter((message) => message.toolCallId === 'read-once')).toHaveLength(
          1,
        );
        expect(
          last.messages.some(
            (message) =>
              message.role === 'system' &&
              message.content.includes('Do not repeat successful writes or commands'),
          ),
        ).toBe(true);
      }
    },
  );
});

describe('Provider completion when model comparison is unavailable', () => {
  it('finishes the active turn without comparison evidence', async () => {
    const turnRuntimes = new Map([['turn', 'provider']]);
    const finishAndAdvance = vi.fn((_taskId: string, turnId: string) => {
      turnRuntimes.delete(turnId);
    });
    const router = Object.assign(Object.create(IpcRouter.prototype), {
      turnRuntimes,
      persistence: {},
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      finishAndAdvance,
    });
    const complete = Reflect.get(IpcRouter.prototype, 'completeProviderTeamTurn') as (
      this: unknown,
      taskId: string,
      turnId: string,
      input: string,
      messageId: string,
      synthesizing: boolean,
      aggregateUsage: undefined,
      publishInput: undefined,
      finalComparison: () => undefined,
    ) => Promise<'completed' | 'failed'>;

    await complete.call(
      router,
      'task',
      'turn',
      'ordinary provider request',
      'message',
      false,
      undefined,
      undefined,
      () => undefined,
    );

    expect(finishAndAdvance).toHaveBeenCalledWith('task', 'turn', 'completed');
    expect(turnRuntimes.has('turn')).toBe(false);
  });

  it('does not finish a turn whose comparison callback marks it stale', async () => {
    const finishAndAdvance = vi.fn();
    const router = Object.assign(Object.create(IpcRouter.prototype), {
      turnRuntimes: new Map([['turn', 'provider']]),
      persistence: {},
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      finishAndAdvance,
    });
    const complete = Reflect.get(IpcRouter.prototype, 'completeProviderTeamTurn') as (
      this: unknown,
      taskId: string,
      turnId: string,
      input: string,
      messageId: string,
      synthesizing: boolean,
      aggregateUsage: undefined,
      publishInput: undefined,
      finalComparison: () => null,
    ) => Promise<'completed' | 'failed'>;

    await complete.call(
      router,
      'task',
      'turn',
      'ordinary provider request',
      'message',
      false,
      undefined,
      undefined,
      () => null,
    );

    expect(finishAndAdvance).not.toHaveBeenCalled();
  });
});

describe('Turn completion when Edit Saga verification evidence is missing', () => {
  function createCompletionHarness(
    openCriterionIds: readonly string[],
    activeCommandSessions = false,
    unconfirmedEdits?: { changed: string[]; unconfirmed: string[] },
  ) {
    const publish = vi.fn();
    const pushRuntimeStatus = vi.fn();
    const handleRuntimeFailure = vi.fn();
    // Mirrors `completeTurnInTransaction`: only `completed` consults the Acceptance Contract, so a
    // refused completion must still be able to terminalize the Turn as `failed`.
    const completeTurnAndFinishGoal = vi.fn((_taskId: string, _turnId: string, state: string) => {
      if (state === 'completed' && openCriterionIds.length > 0)
        throw new AcceptanceEvidenceMissingError(openCriterionIds);
      return {
        event: { type: 'turn.completed', state },
        task: null,
        ...(state === 'completed' && unconfirmedEdits ? { unconfirmedEdits } : {}),
      };
    });
    const cancelTurn = vi.fn().mockResolvedValue(undefined);
    const terminateTurn = vi.fn().mockResolvedValue(undefined);
    const startNextQueued = vi.fn(() => null);
    const quarantinedRuntimeTasks = new Set<string>();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      mailbox: { run: (_taskId: string, action: () => unknown) => Promise.resolve(action()) },
      canceledRuntimeTurns: new Set<string>(),
      quarantinedRuntimeTasks,
      turnRuntimes: new Map<string, string>([['turn-466', 'claude']]),
      teamRequiredTurns: new Set<string>(),
      teamCoordinator: { get: () => undefined },
      pendingTaskTitles: new Map(),
      managedCodingHarness: {
        finishTurn: vi.fn(),
        cancelTurn,
        terminateTurn,
        hasActiveCommandSessions: vi.fn(() => activeCommandSessions),
      },
      attachmentCapabilityByTurn: new Map(),
      attachmentCustodyByTurn: new Map(),
      attachmentCustodyStore: { release: vi.fn() },
      turnStreamingResources: new TurnStreamingResources(vi.fn()),
      turnWorkspaceByTurn: new Map(),
      baselinesByTurn: new Map(),
      fileEditByKey: new Map(),
      codexThreadByTurn: new Map(),
      teamMcpBridge: { unregister: vi.fn() },
      teamSkillExpectedTurns: new Set<string>(),
      teamSkillResolutionByTurn: new Map(),
      resolvedModelByTurn: new Map(),
      resolvedProviderByTurn: new Map(),
      runtimeDiagnosticContextByTurn: new Map(),
      pendingProjectMemoriesByTurn: new Map(),
      managedWorkerTurn: new Map(),
      githubActions: new Map(),
      approvalCoordinator: { turnEnded: vi.fn() },
      pushRuntimeStatus,
      publish,
      persistence: {
        completeTurnAndFinishGoal,
        startNextQueued,
        getActiveTurnId: vi.fn(() => 'turn-466'),
      },
      handleRuntimeFailure,
    });
    return {
      router,
      cancelTurn,
      terminateTurn,
      publish,
      pushRuntimeStatus,
      handleRuntimeFailure,
      completeTurnAndFinishGoal,
      startNextQueued,
      quarantinedRuntimeTasks,
    };
  }

  const handleRuntimeEvent = Reflect.get(IpcRouter.prototype, 'handleRuntimeEvent') as (
    this: unknown,
    kind: 'codex' | 'claude',
    taskId: string,
    turnId: string,
    runtimeEvent: unknown,
  ) => void;

  it.each([true, false])(
    'passes a model pair only to successful completion, refusal=%s',
    (refuse) => {
      const harness = createCompletionHarness(refuse ? ['verification:saga-466'] : []);
      harness.router.turnRuntimes = new Map([['turn-466', 'provider']]);
      const pair = {
        taskId: 'task-466',
        turnId: 'turn-466',
        providerId: 'localai',
        connectionId: 'localai:fixture',
        selected: 'alpha',
        reported: 'beta',
      };
      Reflect.get(IpcRouter.prototype, 'finishAndAdvance').call(
        harness.router,
        pair.taskId,
        pair.turnId,
        'completed',
        undefined,
        undefined,
        undefined,
        pair,
      );
      expect(harness.completeTurnAndFinishGoal.mock.calls).toEqual([
        [pair.taskId, pair.turnId, 'completed', undefined, undefined, pair],
        ...(refuse ? [[pair.taskId, pair.turnId, 'failed', undefined]] : []),
      ]);
      expect(JSON.stringify(harness.publish.mock.calls)).not.toContain('beta');
    },
  );

  async function settleCompletedEvent(harness: ReturnType<typeof createCompletionHarness>) {
    const log = vi.spyOn(secureLogger, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    try {
      handleRuntimeEvent.call(harness.router, 'claude', 'task-466', 'turn-466', {
        type: 'completed',
        finalText: 'ファイルを作成しました',
      });
      await vi.waitFor(() => expect(harness.completeTurnAndFinishGoal).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { warnings: [...warn.mock.calls] };
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  }

  it('finalises a verified Turn through the completion transaction alone', async () => {
    const harness = createCompletionHarness([]);

    await settleCompletedEvent(harness);

    // The post-image verification lives inside `completeTurnAndFinishGoal`'s transaction, so the
    // Turn reaches its terminal state through exactly one persistence call — a second, separate
    // verification call here would put the reads and the decision in different transactions.
    expect(harness.completeTurnAndFinishGoal).toHaveBeenCalledExactlyOnceWith(
      'task-466',
      'turn-466',
      'completed',
      'ファイルを作成しました',
    );
    expect(harness.handleRuntimeFailure).not.toHaveBeenCalled();
    expect(harness.cancelTurn).not.toHaveBeenCalled();
    expect(harness.pushRuntimeStatus).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'idle', errorCode: null }),
    );
  });

  it('does not start the next queued turn while the preceding runtime has an unconfirmed stop', async () => {
    const harness = createCompletionHarness([]);
    harness.quarantinedRuntimeTasks.add('task-466');

    await settleCompletedEvent(harness);

    expect(harness.completeTurnAndFinishGoal).toHaveBeenCalled();
    expect(harness.startNextQueued).not.toHaveBeenCalled();
  });

  it.each([
    ['task-466', 'running', true, true],
    ['another-task', 'running', true, true],
    ['task-466', 'starting', true, true],
    ['another-task', 'starting', true, true],
    ['task-466', 'unconfirmed', true, true],
    ['another-task', 'unconfirmed', true, true],
    ['task-466', 'running', false, false],
    ['another-task', 'running', false, false],
    ['another-task', 'exited', true, false],
  ] as const)(
    'completes a Turn while a command of %s is %s, same Workspace=%s, evidence withheld=%s',
    async (writerTaskId, commandState, sameWorkspace, writersActive) => {
      const root = await mkdtemp(join(tmpdir(), 'sprint-coder-completion-writer-'));
      const writerRoot = join(root, 'writer');
      const editRoot = sameWorkspace ? writerRoot : join(root, 'writer-other');
      await mkdir(join(writerRoot, 'nested'), { recursive: true });
      if (!sameWorkspace) await mkdir(editRoot);
      const binding = await workspaceMutationBinding(editRoot);
      const workspace = {
        source: 'project' as const,
        projectId: 'project-writer',
        primaryRootId: 'edit-root',
        roots: [
          {
            rootId: 'edit-root',
            path: binding.canonicalPath,
            label: 'Workspace',
            role: 'primary' as const,
            status: 'available' as const,
          },
        ],
        digest: 'a'.repeat(64),
      };
      const tools = new ManagedCodingHarness({
        workspaceFor: () => workspace,
        rootIdentityFor: () => binding.rootIdentityDigest,
        policyEpochFor: () => 1,
        authorizer: () => ({ decision: 'deny', reason: 'unused' }),
        command: { persistence: {} as never, publish: () => undefined },
      });
      const sessions: unknown = Reflect.get(tools, 'commandSessions');
      if (!(sessions instanceof ManagedCommandSessions)) throw new Error('Missing sessions');
      let finishCommand = (): void => undefined;
      const aborted = vi.fn();
      const run = vi.spyOn(CommandRunner.prototype, 'run').mockImplementation((_spec, hooks) => {
        hooks?.signal?.addEventListener('abort', aborted);
        if (commandState === 'unconfirmed')
          return Promise.reject(
            new CommandRunnerError(
              'PROCESS_TREE_TERMINATION_FAILED',
              'test termination unconfirmed',
            ),
          );
        if (commandState !== 'starting')
          hooks?.onStarted?.({
            executionId: 'writer-execution',
            pid: 1,
            startedAt: 1,
            processStartIdentity: 'writer',
            executionImageDigest: 'a'.repeat(64),
            executionImageIdentity: 'writer-image',
          });
        return new Promise((resolve) => {
          finishCommand = () =>
            resolve({
              executionId: 'writer-execution',
              exitCode: 0,
              signal: null,
              canceled: false,
              termination: 'natural',
              durationMs: 1,
              outputBytes: 0,
              truncated: false,
            });
        });
      });
      const writer = { taskId: writerTaskId, turnId: 'previous-turn' };
      try {
        tools.startTurn({ ...writer, workspaceId: workspace.digest, policyEpoch: 1 }, 'codex');
        const spec = await prepareExecutionSpec({
          rootId: 'writer-root',
          workspacePath: writerRoot,
          cwd: 'nested',
          executable: process.execPath,
          argv: ['-e', ''],
        });
        const sessionId = '00000000-0000-4000-8000-000000000471';
        const started = sessions.start(spec, writer, {}, sessionId);
        if (commandState === 'unconfirmed')
          await expect(started).rejects.toThrow('test termination unconfirmed');
        else if (commandState !== 'starting') await started;
        if (commandState === 'exited') {
          finishCommand();
          await sessions.wait(sessionId, writer);
        }
        tools.finishTurn(writer.taskId, writer.turnId);
        const harness = createCompletionHarness([]);
        harness.router['managedCodingHarness'] = tools;

        await settleCompletedEvent(harness);

        expect(harness.completeTurnAndFinishGoal).toHaveBeenCalledExactlyOnceWith(
          'task-466',
          'turn-466',
          'completed',
          'ファイルを作成しました',
          ...(writersActive ? [undefined, undefined, true] : []),
        );
        expect(harness.startNextQueued).toHaveBeenCalledOnce();
        expect(harness.handleRuntimeFailure).not.toHaveBeenCalled();
        expect(sessions.poll(sessionId, writer).state).toBe(
          commandState === 'unconfirmed' ? 'failed' : commandState,
        );
        expect(aborted).not.toHaveBeenCalled();

        if (commandState === 'running' || commandState === 'starting') {
          finishCommand();
          await started;
          await sessions.wait(sessionId, writer);
          const retry = createCompletionHarness([]);
          retry.router['managedCodingHarness'] = tools;
          await settleCompletedEvent(retry);
          expect(retry.completeTurnAndFinishGoal).toHaveBeenCalledExactlyOnceWith(
            'task-466',
            'turn-466',
            'completed',
            'ファイルを作成しました',
          );
        }
      } finally {
        finishCommand();
        await tools.dispose();
        run.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('flushes the safe reasoning tail and stops previews before generated images and completion', async () => {
    const harness = createCompletionHarness([]);
    const order: string[] = [];
    const resources = new TurnStreamingResources((_task, _turn, flush) => {
      expect(flush.text).toBe('safe tail\n');
      expect(resources.get('task-466', 'turn-466')).toBeUndefined();
      order.push('reasoning');
    });
    const lease = resources.begin('task-466', 'turn-466')!;
    lease.pushReasoning('safe tail\npassword=raw-carry');
    lease.replaceWatchers(() => [{ stop: () => order.push('watch-stop') }]);
    Object.assign(harness.router, {
      turnStreamingResources: resources,
      ingestGeneratedImages: () => order.push('image.generated'),
    });
    harness.publish.mockImplementation((event: { type: string }) => order.push(event.type));
    try {
      await settleCompletedEvent(harness);
      expect(order).toEqual(['reasoning', 'watch-stop', 'image.generated', 'turn.completed']);
      expect(resources.size).toBe(0);
    } finally {
      resources.dispose();
    }
  });

  it('completes a Turn that leaves a command running, without asking for evidence', async () => {
    const harness = createCompletionHarness([], true, {
      changed: [],
      unconfirmed: ['saga-466'],
    });
    // What continues a Team and marks its delivered reports as handled hears the real outcome.
    const turnEnded = vi.fn();
    harness.router.teamAutoContinue = { turnEnded, refresh: vi.fn(), defersGoal: () => false };

    const { warnings } = await settleCompletedEvent(harness);

    // A dev server that stays up is an ordinary end of a Turn. Persistence is told that a process
    // is still writing, so it records no evidence (the last argument).
    expect(harness.completeTurnAndFinishGoal).toHaveBeenCalledExactlyOnceWith(
      'task-466',
      'turn-466',
      'completed',
      'ファイルを作成しました',
      undefined,
      undefined,
      true,
    );
    expect(warnings).toContainEqual([
      'Turn completed with edits that could not be confirmed',
      expect.objectContaining({ writersActive: true, unconfirmedSagaIds: ['saga-466'] }),
    ]);
    expect(turnEnded).toHaveBeenCalledExactlyOnceWith('task-466', 'turn-466', 'completed');
    // The command is not cancelled to let the Turn end: a background `exec_command` outlives the
    // Turn that started it by design.
    expect(harness.cancelTurn).not.toHaveBeenCalled();
    expect(harness.terminateTurn).not.toHaveBeenCalled();
    expect(harness.startNextQueued).toHaveBeenCalledOnce();
    expect(harness.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'turn.completed', state: 'completed' }),
    );
    expect(harness.pushRuntimeStatus.mock.calls.at(-1)?.[0]).toMatchObject({
      state: 'idle',
      errorCode: null,
    });
  });

  it('still refuses a Turn with a running command when a criterion stays open', async () => {
    const harness = createCompletionHarness(['edit-saga:saga-466'], true);
    await settleCompletedEvent(harness);
    expect(harness.completeTurnAndFinishGoal.mock.calls.map((call) => call[2])).toEqual([
      'completed',
      'failed',
    ]);
    expect(harness.pushRuntimeStatus.mock.calls.at(-1)?.[0]).toMatchObject({
      state: 'failed',
      errorCode: 'ACCEPTANCE_EVIDENCE_MISSING',
    });
  });

  it('describes unmet completion evidence without assuming files changed', async () => {
    const harness = createCompletionHarness(['criterion:requested-edit']);

    await settleCompletedEvent(harness);

    const status = harness.pushRuntimeStatus.mock.calls.at(-1)?.[0] as {
      state: string;
      errorCode: string;
      userMessage: string;
    };
    expect(status.state).toBe('failed');
    expect(status.errorCode).toBe('ACCEPTANCE_EVIDENCE_MISSING');
    expect(status.userMessage).toBe(
      '完了条件を満たす検証結果がないため、Turnを完了として扱えません。未達の条件を確認してから再実行してください。',
    );
    expect(harness.completeTurnAndFinishGoal).toHaveBeenLastCalledWith(
      'task-466',
      'turn-466',
      'failed',
      expect.any(String),
    );
    expect(harness.handleRuntimeFailure).not.toHaveBeenCalled();
    expect(harness.cancelTurn).not.toHaveBeenCalled();
    expect(harness.terminateTurn).not.toHaveBeenCalled();
  });

  it('never blames the Runtime Host for a completion its own Acceptance Contract refused', async () => {
    const harness = createCompletionHarness(['verification:saga-466']);

    await settleCompletedEvent(harness);

    // The event was valid: `RUNTIME_PROTOCOL_ERROR` would tell the user the Runtime Host misbehaved
    // when it was Main's completion gate that refused (issue #466).
    expect(harness.handleRuntimeFailure).not.toHaveBeenCalled();
    expect(harness.completeTurnAndFinishGoal).toHaveBeenLastCalledWith(
      'task-466',
      'turn-466',
      'failed',
      'ファイルを作成しました',
    );
    expect(harness.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'turn.completed', state: 'failed' }),
    );
    const status = harness.pushRuntimeStatus.mock.calls.at(-1)?.[0] as {
      state: string;
      errorCode: string | null;
      userMessage: string | null;
    };
    expect(status.state).toBe('failed');
    expect(status.errorCode).toBe('ACCEPTANCE_EVIDENCE_MISSING');
    expect(status.userMessage).not.toBeNull();
    expect(status.userMessage).not.toContain('無効なイベント');
  });
});

describe('CLI runtime deltas and the anchored assistant message', () => {
  function cliRouter(anchored: string | null) {
    const appendDelta = vi.fn(() => ({ type: 'message.delta' }));
    const publish = vi.fn();
    const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(router, {
      mailbox: { run: (_taskId: string, action: () => unknown) => Promise.resolve(action()) },
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([['turn-cli', 'codex']]),
      persistence: { assistantMessageIdFor: vi.fn(() => anchored), appendDelta },
      publish,
    });
    const handle = Reflect.get(IpcRouter.prototype, 'handleRuntimeEvent') as (
      this: unknown,
      kind: 'codex' | 'claude',
      taskId: string,
      turnId: string,
      event: unknown,
    ) => void;
    return { appendDelta, publish, handle: handle.bind(router) };
  }

  it('continue in the assistant message a graph anchored before the first delta', async () => {
    const { appendDelta, publish, handle } = cliRouter('anchored-message');
    handle('codex', 'task-cli', 'turn-cli', {
      type: 'delta',
      messageId: 'cli-message',
      delta: '図を描きました。',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(appendDelta).toHaveBeenCalledWith(
      'task-cli',
      'turn-cli',
      'anchored-message',
      '図を描きました。',
    );
    expect(publish).toHaveBeenCalledWith({ type: 'message.delta' });
  });

  it('name the message with the CLI id until the Turn has an assistant message', async () => {
    const { appendDelta, handle } = cliRouter(null);
    handle('codex', 'task-cli', 'turn-cli', {
      type: 'delta',
      messageId: 'cli-message',
      delta: 'a',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(appendDelta).toHaveBeenCalledWith('task-cli', 'turn-cli', 'cli-message', 'a');
  });
});

describe('assistant reply preferences on the API provider path', () => {
  it('delivers the preferences fragment to the provider as a system message', () => {
    const content = assistantPreferencesPromptContent({
      ...DEFAULT_ASSISTANT_PREFERENCES,
      tone: 'crisp',
    });
    const messages = providerMessagesFromContext(
      [
        {
          id: 'settings:assistant-preferences:digest',
          taskId: 'task-preferences',
          source: 'system',
          trust: 'system',
          tokenEstimate: 1,
          content,
          createdAt: '2026-11-13T00:00:00.000Z',
          messageId: null,
        },
        {
          id: 'current',
          taskId: 'task-preferences',
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: '実装して',
          createdAt: '2026-11-13T00:00:01.000Z',
          messageId: 'message-current',
        },
      ],
      'message-current',
    );
    expect(messages).toEqual([
      { role: 'system', content },
      { role: 'user', content: '実装して' },
    ]);
  });
});

describe('completed file edit frames', () => {
  it.each([
    ['one', 'one'],
    ['one\n', 'one\n'],
    ['one\ntwo', 'one\ntwo'],
    ['one\ntwo\n', 'one\ntwo\n'],
    ['one\npassword=fixture-only', 'one\npassword=[REDACTED]'],
  ])('delivers the redacted final post-image for %j', async (text, expected) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sc-final-frame-')));
    try {
      const path = join(root, 'sample.txt');
      await writeFile(path, text);
      const send = vi.fn();
      const router = Object.assign(
        Object.create(IpcRouter.prototype) as {
          recordFileChanges(
            taskId: string,
            turnId: string,
            changes: { path: string; kind: 'add' }[],
          ): void;
        },
        {
          turnWorkspaceByTurn: new Map([
            ['turn', { roots: [{ rootId: 'root', label: 'Workspace', path: root }] }],
          ]),
          baselinesByTurn: new Map(),
          fileEditByKey: new Map(),
          persistence: { recordFileChanges: () => null },
          window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } },
        },
      );
      router.recordFileChanges('task', 'turn', [{ path, kind: 'add' }]);
      expect(send).toHaveBeenCalledWith(
        IPC_CHANNELS.fileEditEvent,
        expect.objectContaining({ text: expected, complete: true }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe('starting the queue after a message is queued', () => {
    const startQueuedWhenIdle = Reflect.get(IpcRouter.prototype, 'startQueuedWhenIdle') as (
      this: unknown,
      taskId: string,
    ) => void;

    function createQueueHarness(activeTurnId: string | null, accepting = true) {
      const transition = { started: { event: { taskId: 'task-1584' } } };
      const startNextQueued = vi.fn(() => transition);
      const dispatchQueueTransition = vi.fn();
      const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
      Object.assign(router, {
        quarantinedRuntimeTasks: new Set<string>(),
        updateInstallMutationGate: { isAccepting: () => accepting },
        persistence: { getActiveTurnId: vi.fn(() => activeTurnId), startNextQueued },
        dispatchQueueTransition,
      });
      return { router, startNextQueued, dispatchQueueTransition, transition };
    }

    it('starts the queued message when the Turn already finished', () => {
      const harness = createQueueHarness(null);

      startQueuedWhenIdle.call(harness.router, 'task-1584');

      expect(harness.startNextQueued).toHaveBeenCalledWith('task-1584');
      expect(harness.dispatchQueueTransition).toHaveBeenCalledWith(harness.transition);
    });

    it('leaves the queue alone while a Turn is still running', () => {
      const harness = createQueueHarness('turn-1584');

      startQueuedWhenIdle.call(harness.router, 'task-1584');

      expect(harness.startNextQueued).not.toHaveBeenCalled();
    });

    it('leaves the queue alone while the runtime stop is unconfirmed or an update installs', () => {
      const quarantined = createQueueHarness(null);
      (quarantined.router.quarantinedRuntimeTasks as Set<string>).add('task-1584');
      startQueuedWhenIdle.call(quarantined.router, 'task-1584');
      const installing = createQueueHarness(null, false);
      startQueuedWhenIdle.call(installing.router, 'task-1584');

      expect(quarantined.startNextQueued).not.toHaveBeenCalled();
      expect(installing.startNextQueued).not.toHaveBeenCalled();
    });
  });
});

describe('managed command permission boundary', () => {
  it('does not use Full or escalation to restore revoked network or external write access', () => {
    const permissions = (preset: AccessPreset, ...revokedCapabilities: Capability[]) =>
      commandPermissions({ preset, revokedCapabilities, policyEpoch: 1 }, 1);
    for (const preset of ['ask', 'auto'] as const) {
      expect(permissions(preset)).toEqual({ network: true, full: false, escalation: 'ask' });
      expect(permissions(preset, 'network.fetch')).toEqual({
        network: false,
        full: false,
        escalation: 'deny',
      });
    }
    expect(permissions('full').full).toBe(true);
    for (const revoked of [
      'network.fetch',
      'filesystem.external.write',
      'shell.execute',
    ] as const) {
      expect(permissions('full', revoked)).toEqual({
        full: false,
        network: false,
        escalation: 'ignore',
      });
    }
  });

  it('uses the sealed mode for auto, project rules, stdin and revocation without invoking the reviewer', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sc-permission-')));
    try {
      const { createManagedStdinRequest } = await import('./managed-command-stdin');
      const { WRITE_STDIN_TOOL } = await import('./default-tools');
      const registry = new ToolRegistry();
      registry.register(MANAGED_EXEC_COMMAND_TOOL);
      registry.register(WRITE_STDIN_TOOL);
      const entries = registry.createSnapshot({
        providerId: 'mock',
        workspaceId: 'workspace',
      }).entries;
      const router = Object.create(IpcRouter.prototype) as {
        evaluateToolPermission(
          request: ToolAuthorizationRequest,
          capability: Capability,
        ): Promise<ToolAuthorizationDecision>;
      };
      let preset: AccessPreset = 'auto';
      let epoch = 1;
      const revoked: Capability[] = [];
      const review = vi.fn(async () => {
        throw new Error('unexpected reviewer');
      });
      const rules = {
        valid: true,
        digest: 'digest',
        allow: ['Bash(echo *)'],
        deny: ['Bash(rm *)'],
      };
      Object.assign(router, {
        managedWorkerCall: new Map(),
        commandSandboxCapability: { available: true },
        autoReviewer: { review },
        permissionBroker: new PermissionBroker(
          {
            getPermissionPolicy: () => ({
              preset,
              policyEpoch: epoch,
              expandedPolicy: expandAccessPreset(preset),
              revokedCapabilities: revoked,
            }),
            listPermissionGrants: () => [],
            commitPermissionEvaluation: vi.fn(),
            recordPermissionAudit: vi.fn(),
            readTurnWorkspaceSetForTask: () => ({
              primaryRootId: 'root',
              roots: [{ rootId: 'root', path: root }],
            }),
          } as never,
          undefined,
          { snapshot: () => rules, snapshotGlobal: () => rules },
        ),
      });
      const authorize = (input: unknown, providerName = 'exec_command') =>
        router.evaluateToolPermission(
          {
            context: { taskId: 'task', turnId: 'turn', workspaceId: 'workspace', policyEpoch: 1 },
            callId: 'call',
            entry: entries.find((e) => e.providerName === providerName)!,
            input,
          },
          'shell.execute',
        );
      const prepare = (shellLine: string, mode: 'sandboxed' | 'escalated' | 'full' = 'sandboxed') =>
        prepareExecutionSpec({
          workspacePath: root,
          executable: process.execPath,
          argv: ['-c', shellLine],
          shellLine,
          mode,
        });
      const spec = await prepare('echo ok');
      const result = await authorize(spec);
      expect(result.reason).toBe(
        process.platform === 'linux' ? 'project_settings_allow' : 'preset_auto_sandboxed_command',
      );
      expect(result.beforeExecute?.()).toBe(true);
      expect(result.checkProjectSettings?.()).toBe(true);
      epoch++;
      expect(result.checkProjectSettings?.()).toBe(false);
      expect(result.beforeExecute?.()).toBe(false);
      epoch--;
      if (process.platform !== 'linux') {
        const stdin = createManagedStdinRequest({
          chars: 'abc',
          close: false,
          command: {
            mode: 'sandboxed',
            rootId: 'root',
            sessionId: 'test',
            executable: spec.absoluteExecutable,
            argv: spec.argv,
            cwd: root,
          },
        });
        expect(await authorize(stdin, 'write_stdin')).toMatchObject({
          decision: 'allow',
          reason: 'preset_auto_sandboxed_command',
        });
      }
      for (const line of [
        'a && rm x',
        'echo ok; X=value rm *.tmp',
        'echo ok | (rm "a b")',
        'echo ok\nrm x',
        'a & rm x',
        'if true; then rm x; fi',
        'for f in a; do rm "$f"; done',
        'out="$(rm x)"',
        // PowerShell reads a backtick as an escape, so nothing runs there.
        ...(process.platform === 'win32' ? [] : ['echo `rm x`']),
        '{ rm x; }',
      ])
        expect(await authorize(await prepare(line))).toMatchObject({
          decision: 'deny',
          reason: 'project_settings_deny',
        });
      revoked.push('shell.execute');
      expect(await authorize(spec)).toMatchObject({
        decision: 'deny',
        reason: 'capability_revoked',
      });
      revoked.pop();
      for (const value of ['auto', 'ask'] as const) {
        preset = value;
        // In Auto the command is reviewed instead (`ipc-command-review.test.ts`).
        if (value === 'ask' || process.platform === 'linux')
          expect(await authorize(await prepare('echo ok', 'escalated'))).toMatchObject({
            decision: 'approval_required',
          });
        expect(await authorize(await prepare('a && rm x', 'escalated'))).toMatchObject({
          decision: 'deny',
        });
      }
      expect(await authorize(await prepare('echo a && echo b'))).toMatchObject({
        decision: 'allow',
        reason: 'project_settings_allow',
      });
      for (const line of [
        'echo *',
        'echo a && unknown',
        'echo $(unknown)',
        'PATH=. echo a',
        'if echo a; then echo b; fi',
      ])
        expect(await authorize(await prepare(line))).toMatchObject({
          decision: 'approval_required',
        });
      preset = 'full';
      for (const line of [
        'a && rm x',
        'if true; then rm x; fi',
        'for f in a; do rm "$f"; done',
        'out="$(rm x)"',
        // PowerShell reads a backtick as an escape, so nothing runs there.
        ...(process.platform === 'win32' ? [] : ['echo `rm x`']),
      ])
        expect(await authorize(await prepare(line, 'full'))).toMatchObject({
          decision: 'deny',
          reason: 'project_settings_deny',
        });
      expect(review).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
