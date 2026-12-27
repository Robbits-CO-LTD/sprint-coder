import Database from 'better-sqlite3';
import {
  GOAL_AUTO_CONTINUE_REQUEST,
  parseGoalConclusion as sharedConclusion,
  RESUME_TURN_REQUEST,
} from '@sprint-coder/contracts';
import { parseGoalConclusion as mainConclusion } from './goal-outcome';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  linkSync,
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ProviderExecutionRequest,
  comparedTurnCompletionSchema,
  turnEventSchema,
  DEFAULT_ASSISTANT_PREFERENCES,
  goalStartInputSchema,
  turnQueueInputSchema,
  turnStartInputSchema,
} from '@sprint-coder/contracts';
import { assistantPreferencesPromptContent } from './assistant-preferences-prompt';
import {
  CONTEXT_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
  estimateTokens,
  type PreparedContext,
} from './context-ledger';
import { applyWorkerContextInheritance } from './team-worker-runtime';
import { WITHDRAWN_APPROVALS_FRAGMENT_ID_PREFIX } from './context-reminder';
import {
  isExistingTeamFollowupInput,
  isTeamScenarioInput,
  requiresTeamWorkersInput,
} from './team-tools';
import {
  ToolRegistry,
  createExecutionSpec,
  createSessionGrant,
  createToolDefinition,
  createToolId,
  expandAccessPreset,
  workerStates,
  type AccessPreset,
} from '@sprint-coder/domain';
import {
  legacyExpandAccessPreset,
  legacyExpandAccessPresetBefore526,
  legacyExpandAccessPresetBeforeProtectedExternalReadAsk,
  legacyExpandAccessPresetBeforeFullProtectedPlaces,
  type LegacyExpandedAccessPolicy,
} from './permission-preset-legacy-rules';
import { createHash, randomUUID } from 'node:crypto';
import { ApprovalCoordinator } from './approval-coordinator';
import { secureLogger } from './secure-logger';
import {
  createManagedStdinRequest,
  managedStdinApprovalExecution,
  managedStdinApprovalTarget,
  managedStdinEphemeralExecution,
} from './managed-command-stdin';
import { createDefaultToolBroker, startMockTurnCatalog } from './default-tools';
import { electronTestExecutablePath } from './electron-test-runtime';
import { parseGapSnapshot, startEventLoopGapSampler } from './persistence-bridge-gap-sampler';
import { ToolBroker } from './tool-broker';
import { goalResumeText } from './goal-resume';
import {
  AUTO_DECISION_LIST_SQL,
  AUTO_DECISION_TALLY_SQL,
  AcceptanceEvidenceMissingError,
  MAX_VERIFIABLE_POST_IMAGE_BYTES,
  readVerifiablePostImage,
  SealedPostImageUnsupportedError,
  CANVAS_NODE_POSITIONS_MAX_ENTRIES,
  CanvasViewConflictError,
  InvalidCanvasViewError,
  ImageAttachmentLimitError,
  ImageAttachmentAcceptanceError,
  NATIVE_ADDED_FILE_MODE,
  NotFoundError,
  OperationConflictError,
  SqliteEditSagaLeaseGuard,
  SqlitePersistenceClient,
  SteerStaleError,
  TaskStillRunningError,
  TeamRehireBlockedError,
  TurnActiveError,
  toApprovalSummary,
  validateCanvasCamera,
  validateCanvasNodePositions,
  __persistenceRecoveryTestables,
  FULL_ACCESS_RISK_ACKNOWLEDGEMENT_VERSION,
} from './persistence';
import { loadNativeSafeFs, nativeSafeFsAddonPath, NativeSafeFsError } from './native-safe-fs';
import { currentWorkspaceRootIdentityDigest } from './path-guard';
import { structuredPatchDigest, type PreparedStructuredPatch } from './structured-patch';
import { nextGraphDocument } from './graph-document';
import { GraphRenderService } from './graph-render';
import { BUILTIN_TEAM_SKILL_FRAGMENT_ID } from './team-skill';
import { SkillSettingsService } from './skill-settings-service';
import {
  TEAM_USAGE_OFFER_FRAGMENT_PREFIX,
  teamUsageGuidance,
  teamUsageOfferFragmentId,
} from './team-usage-mode';
import { modelSelectionForRuntime } from './connection-identity';
import { PROVIDER_STREAM_LIMITS, ProviderQuotaExceededError } from './provider-stream-budget';
import { buildProviderFailureDiagnostic } from './provider-failure-diagnostic';
import {
  EditSagaCrashError,
  EditSagaExecutor,
  PersistenceEditSagaStore,
  journaledPatchDigest,
  stageEditSagaRequest,
  type EditArtifactRepository,
  type EditEffectBoundary,
  type EditSagaLeaseAccess,
  type EditSagaStep,
  type OperationObservation,
} from './edit-saga';
import {
  EditArtifactStore,
  createEditArtifactReference,
  type EditArtifactOwner,
  type EditArtifactRef,
} from './edit-artifact-store';
import {
  MutationClockRollbackError,
  MutationLeaseBusyError,
  MutationLeaseStaleError,
  MutationQuarantinedError,
  mutationWorkspaceKey,
  type MutationLeaseToken,
} from './mutation-lease';
import {
  createNativeMutationIntentSeed,
  type NativeMutationIntentSeed,
  type NativeMutationRevision,
} from './native-mutation-intent';

const cleanup: string[] = [];
const runsWithElectronAbi = process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1';
// Issue #692 diagnostic: the Electron child samples its own real event-loop gap (real clocks, not
// the fake ones cases install) into a fixed-size file that the bridge reads on failure.
if (runsWithElectronAbi && process.env['SPRINT_CODER_BRIDGE_GAP_FILE'])
  startEventLoopGapSampler(process.env['SPRINT_CODER_BRIDGE_GAP_FILE']);
// The bridge runs the full SQLite integration suite in a child Electron process. Native startup,
// the Windows-only Job Object case, and hosted-runner contention can exceed a short timeout: the
// suite passed the 60 s mark on hosted macOS and Linux runners once it grew past ~190 cases
// (PR #471 / #474), so every platform gets the same generous budget. By 2026-12 it took 149-173 s
// on hosted runners, and one Windows run was killed at the 180 s limit.
const persistenceBridgeTimeoutMs = 300_000;
const artifactIt = it.skipIf(process.platform === 'win32');
const commandExecutionIt = it.skipIf(process.platform === 'win32');
const windowsCommandGateIt = it.runIf(process.platform === 'win32');

afterEach(async () => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
  // Sequential synchronous SQLite tests can starve worker RPC acknowledgement delivery.
  // Yield through the real event loop after cases restore their fake clocks.
  await yieldToEventLoop();
});

function createPersistence(
  options: {
    verifyNativeSession?: typeof verifyTestNativeSession;
    invalidateNativeWorkspace?: (workspaceKey: string, minimumFence: string) => void;
  } = {},
): { persistence: SqlitePersistenceClient; path: string } {
  // Resolved, because a PathGuard hands the Edit Saga a canonical path that has already been
  // through `realpath` and the completion verifier re-resolves it. `tmpdir()` is itself a symlink
  // on macOS, so an unresolved fixture root would look like a swapped parent directory.
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'sprint-coder-persistence-')));
  cleanup.push(directory);
  const path = join(directory, 'test.sqlite3');
  return {
    persistence: new SqlitePersistenceClient(
      path,
      options.verifyNativeSession ?? verifyTestNativeSession,
      options.invalidateNativeWorkspace,
    ),
    path,
  };
}

function verifyTestNativeSession(binding: {
  id: string;
  workspaceKey: string;
  fence: string;
}): void {
  if (
    !['6'.repeat(32), 'b'.repeat(32)].includes(binding.id) ||
    !/^[a-f0-9]{64}$/.test(binding.workspaceKey) ||
    !/^[1-9][0-9]*$/.test(binding.fence)
  )
    throw new MutationLeaseStaleError();
}

function bindMutationWorkspace(
  persistence: SqlitePersistenceClient,
  taskId: string,
  path: string,
  rootIdentityDigest: string,
): string {
  // Production seals the root's real identity, and the completion verifier compares the sealed
  // digest against the directory that is there now. A fixture binding a made-up digest to a real
  // directory would describe a root that never existed; fall back to the caller's value only for
  // the paths that are themselves made up.
  const sealed = currentWorkspaceRootIdentityDigest(path) ?? rootIdentityDigest;
  const workspaceKey = mutationWorkspaceKey(path, sealed);
  persistence.setWorkspaceBinding(taskId, { path, workspaceKey, rootIdentityDigest: sealed });
  return workspaceKey;
}

function reviewerFixture() {
  return {
    selection: {
      kind: 'chat' as const,
      ref: { source: 'created' as const, skillId: 'reviewer', digest: 'b'.repeat(64) },
      arguments: 'review this',
    },
    name: 'Reviewer',
    description: 'Review safely',
    content: 'Review $ARGUMENTS carefully.',
    packagePath: '/tmp/sprint-coder-skill-revisions/created/reviewer/b',
    activationPolicy: 'auto-allowed' as const,
    compatibility: {
      profile: 'portable' as const,
      runtimeSupport: {
        codex: 'full' as const,
        claude: 'full' as const,
        grok: 'full' as const,
        provider: 'full' as const,
      },
      features: ['standard:description', 'standard:name'],
      requestedTools: [],
      warnings: [],
      blockers: [],
      requiresConversion: false,
      nativeModeConsentRequired: false,
    },
  };
}

/** A Worker's reply is not drawn on screen, so its base prompt alone leaves out the figures. */
function asWorkerFragment(fragment: PreparedContext['fragments'][number]) {
  return fragment.content === CONTEXT_SYSTEM_PROMPT
    ? {
        ...fragment,
        content: WORKER_SYSTEM_PROMPT,
        tokenEstimate: estimateTokens(WORKER_SYSTEM_PROMPT),
      }
    : fragment;
}

if (runsWithElectronAbi)
  describe('initial request projection', () => {
    const modelId = 'fixture-model';
    async function fixture() {
      const { IpcRouter } = await import('./ipc');
      const { ManagedCodingHarness } = await import('./provider-workspace-tools');
      const { persistence, path } = createPersistence();
      const taskId = persistence.createTask('Projection fixture').id;
      const now = new Date().toISOString();
      const connection = persistence.createProviderConnection({
        id: 'localai:projection',
        providerId: 'localai',
        runtimeKind: 'openai_compatible',
        displayName: 'Projection',
        enabled: true,
        secretReference: null,
        verification: { status: 'unverified', verifiedAt: null, expiresAt: null, message: null },
        rateLimit: {
          mode: 'auto',
          maxConcurrentRequests: 2,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: now,
        updatedAt: now,
      });
      persistence.setTaskModelSelection(taskId, {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: modelId,
      });
      const harness = new ManagedCodingHarness({
        rootIdentityFor: () => undefined,
        workspaceFor: () => persistence.getEffectiveWorkspaceSet(taskId),
        policyEpochFor: () => persistence.getPermissionPolicy(taskId).policyEpoch,
        revokedCapabilitiesFor: () => persistence.getPermissionPolicy(taskId).revokedCapabilities,
        authorizer: () => {
          throw new Error('No tool execution expected');
        },
      });
      const startCatalog = vi.spyOn(harness, 'startTurn');
      const consent = vi.fn().mockResolvedValue(undefined);
      const runtime = {
        execute: vi.fn((_connection: unknown, _request: ProviderExecutionRequest) =>
          (async function* () {
            yield { type: 'output_delta' as const, text: 'fixture' };
            yield { type: 'completed' as const, stopReason: 'stop' };
          })(),
        ),
      };
      const router = Object.assign(Object.create(IpcRouter.prototype), {
        persistence,
        managedCodingHarness: harness,
        providerRegistry: { resolve: () => runtime },
        compatibleRuntime: runtime,
        providerProfiles: { get: () => ({ computeLocation: 'local' }) },
        teamSkillReady: true,
        skillSettings: { pinnedAutoCandidates: () => [] },
        modelCatalog: { revision: 1, find: () => ({ toolCalling: { value: true } }) },
        providerVerification: { requireVerifiedForExecution: async () => connection },
        ensureProviderEndpointConsent: consent,
        providerEgressTrustForConnection: () => 'trusted-local',
        providerImageAttachmentStillValid: async () => true,
        turnRuntimes: new Map(),
        turnMessageIds: new Map(),
        providerExecutionIdByTurn: new Map(),
        providerAbortByTurn: new Map(),
        attachmentCapabilityByTurn: new Map(),
        teamSkillExpectedTurns: new Set(),
        teamSkillResolutionByTurn: new Map(),
        permissionBroker: {
          evaluate: () => ({
            decision: 'allow',
            reason: 'fixture',
            policyEpoch: 1,
            evaluationTrace: [],
            permit: { id: 'fixture' },
          }),
          revalidate: () => ({ valid: true, reason: 'fixture' }),
        },
        mailbox: { run: async (_id: string, action: () => unknown) => action() },
        publish: vi.fn(),
        sendContextInput: vi.fn(),
        acknowledgeRuntimeContext: vi.fn(),
        applyProviderTurnEvent: vi.fn(),
        beginProviderSynthesis: vi.fn(),
        completeProviderTeamTurn: vi.fn(),
        finishAndAdvance: vi.fn(),
        finishProviderFailureWithDiagnostic: vi.fn(),
        cancelProviderExecution: vi.fn(),
      });
      const db = Reflect.get(persistence, 'db') as Database.Database;
      const changes = () => db.prepare('SELECT total_changes() AS n').get();
      const estimate = (text: string, extras = {}) => {
        const before = changes();
        const result = router.previewInitialRequest({
          text,
          taskId,
          connectionId: connection.id,
          modelId,
          generation: 1,
          contextLimit: 8192,
          desiredOutput: 100,
          outputLimit: 99,
          separateReservation: null,
          skills: [],
          attachmentIds: [],
          ...extras,
        });
        expect(changes()).toEqual(before);
        expect(startCatalog).not.toHaveBeenCalled();
        expect(consent).not.toHaveBeenCalled();
        expect(router.publish).not.toHaveBeenCalled();
        expect(runtime.execute).not.toHaveBeenCalled();
        return result;
      };
      return { taskId, router, persistence, db, path, estimate, runtime, connection, consent };
    }

    it.each([
      'short',
      'compact',
      'summary',
      'revoked',
      'selected',
      'image',
      'background',
      'stale',
      'assigned',
      'corrupt',
      'team',
      'denied',
      'project',
    ])('matches the first authorized mock request: %s', async (scenario) => {
      const { taskId, router, persistence, estimate, runtime, connection, db, path } =
        await fixture();
      const compatible = await import('./openai-compatible-provider-client');
      const convert = vi.spyOn(compatible, 'openAICompatibleChatCompletionRequest');
      const auth = vi.spyOn(
        await import('./provider-egress'),
        'authorizeOfficialApiProviderEgress',
      );
      const images = vi.spyOn(persistence, 'getAcceptedImageAttachments');
      try {
        if (scenario === 'project') {
          const project = persistence.createProject('Synthetic');
          persistence.setProjectInstruction({
            projectId: project.id,
            expectedRevision: project.revision,
            instruction: 'Synthetic project instruction',
          });
          persistence.assignTaskToProject({
            projectId: project.id,
            taskId,
            expectedProjectId: null,
          });
        }
        const long = 'x'.repeat(76803);
        let text = scenario === 'compact' ? long : 'review this';
        if (scenario === 'summary') {
          const previous = persistence.startTurn(taskId, long);
          persistence.cancelTurn(taskId, previous.turnId);
        }
        const now = new Date().toISOString();
        if (['background', 'stale', 'assigned', 'corrupt'].includes(scenario)) {
          const owner = startExecutingTurn(persistence, taskId);
          persistence.createBackgroundActivity({
            id: 'bg',
            taskId,
            ownerThreadId: taskId,
            ownerTurnId: owner.turnId,
            kind: 'scheduler',
            wakePolicy: 'nextSafePoint',
            requiredCapabilities: [],
            volumeQuotaBytes: 1000,
            createdAt: now,
          });
          persistence.transitionBackgroundActivity('bg', 'running', now);
          persistence.changeStage(taskId, owner.turnId, 'synthesizing');
          persistence.completeTurn(taskId, owner.turnId, 'completed');
          persistence.completeBackgroundActivity({
            activityId: 'bg',
            completionId: 'result',
            outcome: 'completed',
            payload: 'synthetic completion payload',
            outputCursor: 1,
            completedAt: now,
          });
          if (scenario === 'assigned') {
            // A completed turn releases unconsumed assignments. Pin a still-owned row instead.
            db.prepare(
              "UPDATE background_completions SET state='attached',target_turn_id=?,attached_at=? WHERE completion_id='result'",
            ).run(owner.turnId, now);
          }
          if (scenario === 'corrupt') {
            db.prepare("UPDATE background_completions SET payload = 'damaged'").run();
            expect(estimate(text).status).toBe('unavailable');
            expect(() => persistence.startTurn(taskId, text)).toThrow(/integrity/i);
            return;
          }
        }
        if (scenario === 'revoked' || scenario === 'stale')
          persistence.revokePermissionCapability(taskId, 'filesystem.external.read', now);
        const candidate = reviewerFixture();
        router.skillSettings.pinnedAutoCandidates = () => [candidate];
        persistence.setSkillCatalogContextProvider(() => 'Synthetic catalog');
        persistence.setGlobalInstructionProvider(() => 'Global rule');
        const skills =
          scenario === 'selected'
            ? [{ ...candidate, content: 'Review review this carefully.' }]
            : [];
        const attachmentIds =
          scenario === 'image'
            ? [
                persistence.createDraftImageAttachment({
                  taskId,
                  fileName: 'first.png',
                  mimeType: 'image/png',
                  bytes: Buffer.from('canonical-first'),
                  createdAt: now,
                }).id,
              ]
            : [];
        if (scenario === 'team') {
          const { TeamOfferWorkspaceGate } = await import('./team-workspace-repository');
          const { CONTEXT_HARD_CAP_TOKENS } = await import('./context-ledger');
          const check = vi.fn().mockResolvedValue(undefined);
          const gate = new TeamOfferWorkspaceGate({
            check,
            workspaceKey: () => persistence.getEffectiveWorkspaceSet(taskId).digest,
          });
          bindMutationWorkspace(
            persistence,
            taskId,
            dirname(path),
            currentWorkspaceRootIdentityDigest(dirname(path))!,
          );
          persistence.setTeamUsageMode('auto');
          persistence.setTeamUsageOfferProvider(
            ({ requestedOnly }) => !!requestedOnly || gate.isReady(taskId),
          );
          const project = (value: string) => persistence.previewTurn(taskId, value, [], []).context;
          const boundary = () =>
            Math.floor(
              0.8 *
                (CONTEXT_HARD_CAP_TOKENS -
                  project('a')
                    .fragments.filter((f) => f.source !== 'history')
                    .reduce((n, f) => n + f.tokenEstimate, 0)),
            );
          const cold = boundary();
          await gate.refresh(taskId);
          const warm = boundary();
          expect(cold).not.toBe(warm);
          text = 'x'.repeat(Math.max(cold, warm) * 3);
          const refreshed = project(text).compacted;
          check.mockRejectedValueOnce(new Error('fixture workspace changed'));
          await gate.refresh(taskId);
          expect(project(text).compacted).not.toBe(refreshed);
          const uncertain = estimate(text);
          expect(uncertain).toMatchObject({
            remaining: null,
            inputExceeded: false,
            insufficientContext: false,
            insufficientOutputLimit: true,
          });
          expect(check).toHaveBeenCalledTimes(2);
          convert.mockClear();
          await gate.refresh(taskId);
          expect(project(text).compacted).toBe(refreshed);
        }
        if (scenario === 'compact' || scenario === 'summary') {
          const before = persistence.previewTurn(taskId, text, [], []).context;
          expect(before.compacted).toBe(scenario === 'compact');
          expect(before.fragments.some((f) => f.source === 'compaction')).toBe(true);
        }
        const projected = estimate(text, { skills: skills.map((s) => s.selection), attachmentIds });
        expect(projected.status).toBe('estimated');
        if (scenario === 'team') expect(projected.remaining).toBeNull();
        expect(images).not.toHaveBeenCalled();
        expect(auth).not.toHaveBeenCalled();
        expect(convert).toHaveBeenCalledOnce();
        const wire = convert.mock.results[0]!.value;
        convert.mockRestore();
        const started = persistence.startTurn(
          taskId,
          text,
          skills,
          false,
          attachmentIds,
          () => true,
        );
        if (attachmentIds.length) {
          expect(projected.missing).toContain('images');
          const {
            buildProviderImageAttachmentSelectionIdentity,
            imageAttachmentSelectionIdentityDigest,
          } = await import('./image-attachment-capability');
          const snapshot = {
            runtimeKind: 'provider' as const,
            connectionId: connection.id,
            providerId: connection.providerId,
            modelId,
            value: true,
            revision: 'a'.repeat(64),
            capturedAtMs: Date.now(),
          };
          const selectionIdentity = imageAttachmentSelectionIdentityDigest(
            buildProviderImageAttachmentSelectionIdentity(
              persistence.getImageAttachmentAcceptanceSelection(taskId),
              snapshot,
            )!,
          );
          router.attachmentCapabilityByTurn.set(started.turnId, {
            kind: 'provider_inline',
            snapshot,
            selectionIdentity,
          });
        }
        router.turnRuntimes.set(started.turnId, 'provider');
        if (scenario === 'denied')
          router.ensureProviderEndpointConsent.mockRejectedValueOnce(new Error('denied'));
        await router.startProviderTurn(
          started,
          connection.id,
          started.teamTurn,
          started.autoSkills,
        );
        expect(router.ensureProviderEndpointConsent).toHaveBeenCalledWith(connection);
        if (scenario === 'denied') {
          expect(runtime.execute).not.toHaveBeenCalled();
          expect(auth).not.toHaveBeenCalled();
          expect(router.finishAndAdvance).toHaveBeenCalledWith(taskId, started.turnId, 'failed');
          return;
        }
        expect(runtime.execute).toHaveBeenCalledOnce();
        const sent = runtime.execute.mock.calls[0]![1];
        expect(auth.mock.calls[0]![0].payloadDigest).toBe(
          createHash('sha256')
            .update(JSON.stringify({ messages: sent.messages, tools: sent.tools }))
            .digest('hex'),
        );
        if (attachmentIds.length) {
          expect(auth.mock.calls[0]![0].attachmentByteCount).toBe(
            Buffer.byteLength('canonical-first'),
          );
          expect(sent.messages.some((m) => m.inlineImages?.length)).toBe(true);
        }
        const actual = compatible.openAICompatibleChatCompletionRequest(
          {
            ...sent,
            messages: sent.messages.map(({ inlineImages: _images, ...message }) => message),
          },
          connection.providerId,
        );
        expect(actual).toEqual(wire);
        if (scenario === 'project')
          expect(JSON.stringify(actual.messages)).toContain('Synthetic project instruction');
        expect(JSON.stringify(actual.tools).includes('read_external_file')).toBe(
          !['revoked', 'stale'].includes(scenario),
        );
        expect(JSON.stringify(actual.messages).includes('synthetic completion payload')).toBe(
          scenario === 'background',
        );
        if (skills.length)
          expect(JSON.stringify(actual.messages)).toContain('Review review this carefully.');
      } finally {
        convert.mockRestore();
        auth.mockRestore();
        images.mockRestore();
        persistence.close();
      }
    });
    it.each([
      'sample を Sprint Coder 用に変換してください',
      'このリポジトリから実装系skillを入れて\nhttps://github.com/example/skills',
    ])('does not project a normal request when installation owns the turn: %s', async (text) => {
      const { persistence, taskId, estimate, router, runtime } = await fixture();
      try {
        expect(estimate(text).status).toBe('estimated');
        persistence.setAccessPreset(taskId, 'full');
        expect(estimate(text).status).toBe('unavailable');
        const runSkillInstallation = vi.fn();
        Object.assign(router, {
          canceledRuntimeTurns: new Set(),
          quarantinedRuntimeTasks: new Set(),
          quarantinedRuntimeKinds: new Set(),
          turnStreamingResources: { begin: () => ({}) },
          runSkillInstallation,
        });
        await router.startSelectedRuntime(persistence.startTurn(taskId, text), true);
        expect(runSkillInstallation).toHaveBeenCalledOnce();
        expect(runtime.execute).not.toHaveBeenCalled();
      } finally {
        persistence.close();
      }
    });

    it('excludes incompatible CLI Skills from ordinary provider estimates', async () => {
      const { persistence, estimate } = await fixture();
      try {
        const { selection } = reviewerFixture();
        expect(
          estimate('fixture', {
            skills: [{ ...selection, ref: { ...selection.ref, source: 'agents' } }],
          }).status,
        ).toBe('unavailable');
        const unknown = estimate('fixture', { skills: [selection] });
        expect(unknown.missing).toContain('skills');
        expect(unknown.remaining).toBeNull();
      } finally {
        persistence.close();
      }
    });

    it('holds the history budget until a failed built-in preparation recovers at acceptance', async () => {
      const { CONTEXT_HARD_CAP_TOKENS } = await import('./context-ledger');
      const { taskId, router, persistence, estimate } = await fixture();
      try {
        router.teamSkillReady = false;
        const getStore = vi
          .fn()
          .mockRejectedValueOnce(new Error('synthetic failure'))
          .mockResolvedValue({ installBuiltin: vi.fn() });
        const refreshContextCatalog = vi.fn();
        const markContextCatalogUnavailable = vi.fn();
        Object.assign(router.skillSettings, {
          getStore,
          refreshContextCatalog,
          markContextCatalogUnavailable,
          resolveSelections: vi.fn().mockResolvedValue([]),
        });
        expect(await router.ensureBuiltinSkills()).toBe(false);
        expect(markContextCatalogUnavailable).toHaveBeenCalledOnce();
        persistence.setSkillCatalogContextProvider(() =>
          router.teamSkillReady ? 'ready'.repeat(150) : 'minimal',
        );
        const project = (text: string) => persistence.previewTurn(taskId, text, [], []).context;
        const reserved = project('x')
          .fragments.filter((f) => f.source !== 'history')
          .reduce((sum, f) => sum + f.tokenEstimate, 0);
        const text = 'x'.repeat(Math.floor((CONTEXT_HARD_CAP_TOKENS - reserved) * 0.8) * 3);
        expect(project(text).compacted).toBe(false);
        const prior = estimate(text);
        expect(getStore).toHaveBeenCalledOnce();
        expect(refreshContextCatalog).not.toHaveBeenCalled();
        expect(await router.resolveTurnSkills(taskId, text, [])).toEqual([]);
        expect(getStore).toHaveBeenCalledTimes(2);
        expect(refreshContextCatalog).toHaveBeenCalledOnce();
        expect(project(text).compacted).toBe(true);
        const recovered = estimate(text);
        expect(recovered.remaining).not.toBeNull();
        expect(recovered.missing).not.toContain('history');
        expect(recovered.missing).not.toContain('skills');
        expect(recovered.estimatedInput).toBeLessThan(prior.estimatedInput);
        const started = persistence.startTurn(taskId, text);
        expect(
          persistence
            .prepareContext(taskId, started.turnId)
            .fragments.some((f) => f.source === 'compaction'),
        ).toBe(true);
        expect(prior).toMatchObject({
          status: 'estimated',
          remaining: null,
          availableOutput: null,
          inputExceeded: false,
          insufficientContext: false,
          insufficientOutputLimit: true,
          missing: expect.arrayContaining(['skills', 'history']),
        });
      } finally {
        persistence.close();
      }
    });

    it.each([true, false])(
      'rejects a requested Creator before candidate lookup when tools are disabled (explicit: %s)',
      async (explicit) => {
        const { bindBuiltinSkillCreatorForTurn } = await import('./skill-creator-builtin');
        const { taskId, router, persistence, estimate } = await fixture();
        try {
          const text = explicit ? 'fixture' : 'Skillを作って';
          const skills = explicit ? bindBuiltinSkillCreatorForTurn('Skillを作って', []) : [];
          const candidates = vi.fn().mockReturnValue([]);
          router.skillSettings.pinnedAutoCandidates = candidates;
          router.modelCatalog.find = () => ({ toolCalling: { value: false } });
          const rejected = estimate(text, { skills });
          await expect(router.resolveTurnSkills(taskId, text, skills)).rejects.toThrow(
            'この接続ではSkillを作れません',
          );
          expect(rejected.status).toBe('unavailable');
          expect(rejected).not.toHaveProperty('insufficientOutputLimit');
          expect(candidates).not.toHaveBeenCalled();
          expect(estimate('ordinary').status).toBe('estimated');
          router.modelCatalog.find = () => ({ toolCalling: { value: true } });
          expect(estimate(text, { skills })).toMatchObject({
            status: 'estimated',
            remaining: null,
            missing: expect.arrayContaining(['skills', 'history']),
          });
        } finally {
          persistence.close();
        }
      },
    );

    it('attributes global instructions to system and not history', async () => {
      const { persistence, estimate } = await fixture();
      try {
        const before = estimate('fixture');
        persistence.setGlobalInstructionProvider(() => 'synthetic global instruction');
        const after = estimate('fixture');
        expect(after.breakdown.history).toBe(before.breakdown.history);
        expect(after.breakdown.system - before.breakdown.system).toBe(
          after.estimatedInput -
            before.estimatedInput -
            (after.breakdown.formatting - before.breakdown.formatting),
        );
        expect(after.estimatedInput).toBeGreaterThan(before.estimatedInput);
      } finally {
        persistence.close();
      }
    });

    it('holds only refresh-sensitive Team projections without probing the workspace', async () => {
      const { TeamOfferWorkspaceGate } = await import('./team-workspace-repository');
      const { persistence, taskId, estimate, path } = await fixture();
      try {
        let clock = 0;
        const check = vi.fn().mockResolvedValue(undefined);
        const gate = new TeamOfferWorkspaceGate({
          check,
          nowMs: () => clock,
          ttlMs: 10,
          workspaceKey: () => {
            const workspace = persistence.getEffectiveWorkspaceSet(taskId);
            return workspace.roots.length ? workspace.digest : null;
          },
        });
        persistence.setTeamUsageMode('auto');
        persistence.setTeamUsageOfferProvider(
          ({ requestedOnly }) => !!requestedOnly || gate.isReady(taskId),
        );
        expect(estimate('fixture').remaining).not.toBeNull();
        bindMutationWorkspace(persistence, taskId, dirname(path), 'a'.repeat(64));
        const cold = estimate('fixture');
        expect(check).not.toHaveBeenCalled();
        expect(cold).toMatchObject({ remaining: null, insufficientOutputLimit: true });
        expect(cold.missing).toContain('history');
        await gate.refresh(taskId);
        const ready = estimate('fixture');
        expect(ready.estimatedInput).not.toBe(cold.estimatedInput);
        clock = 11;
        expect(estimate('fixture')).toEqual(cold);
        expect(check).toHaveBeenCalledOnce();
        persistence.setTeamUsageMode('explicit');
        expect(estimate('fixture').remaining).not.toBeNull();
      } finally {
        persistence.close();
      }
    });

    it('retains a known estimate for uncounted references until a background result depends on them', async () => {
      const { persistence, taskId, estimate, path, db } = await fixture();
      try {
        const project = persistence.createProject('Fixture project');
        const root = dirname(path);
        const identity = currentWorkspaceRootIdentityDigest(root)!;
        writeFileSync(join(root, 'example.txt'), 'reference fixture');
        bindMutationWorkspace(persistence, taskId, root, identity);
        persistence.assignTaskToProject({ projectId: project.id, taskId, expectedProjectId: null });
        db.prepare('UPDATE projects SET workspace_roots_configured = 0 WHERE id = ?').run(
          project.id,
        );
        db.prepare('UPDATE tasks SET legacy_project_workspace_fallback = 1 WHERE id = ?').run(
          taskId,
        );
        persistence.addProjectReference({
          projectId: project.id,
          sourceTaskId: taskId,
          relativePath: 'example.txt',
          registeredRootIdentity: identity,
        });
        const result = estimate('fixture', { contextLimit: 1 });
        expect(result.missing).toContain('projectReferences');
        expect(result.missing).not.toContain('history');
        expect(result.inputExceeded).toBe(true);
        const owner = startExecutingTurn(persistence, taskId);
        const now = new Date().toISOString();
        persistence.createBackgroundActivity({
          id: 'bg',
          taskId,
          ownerThreadId: taskId,
          ownerTurnId: owner.turnId,
          kind: 'scheduler',
          wakePolicy: 'nextSafePoint',
          requiredCapabilities: [],
          volumeQuotaBytes: 1000,
          createdAt: now,
        });
        persistence.transitionBackgroundActivity('bg', 'running', now);
        persistence.changeStage(taskId, owner.turnId, 'synthesizing');
        persistence.completeTurn(taskId, owner.turnId, 'completed');
        persistence.completeBackgroundActivity({
          activityId: 'bg',
          completionId: 'result',
          outcome: 'completed',
          payload: 'synthetic',
          outputCursor: 1,
          completedAt: now,
        });
        const read = vi.spyOn(
          persistence as unknown as { readReferenceForModel: () => unknown },
          'readReferenceForModel',
        );
        expect(estimate('fixture').remaining).toBeNull();
        db.prepare(
          "UPDATE background_completions SET payload = ? WHERE completion_id = 'result'",
        ).run('あ'.repeat(8001));
        expect(estimate('fixture').remaining).not.toBeNull();
        expect(read).not.toHaveBeenCalled();
        read.mockRestore();
      } finally {
        persistence.close();
      }
    });
  });

if (runsWithElectronAbi)
  describe('provider connections', () => {
    it.each(['manual', 'nextSafePoint'] as const)(
      'projects background selection and Project instructions without consuming %s results',
      (wakePolicy) => {
        const { persistence } = createPersistence();
        try {
          const project = persistence.createProject('Preview Project');
          persistence.setProjectInstruction({
            projectId: project.id,
            expectedRevision: project.revision,
            instruction: 'Synthetic rule',
          });
          persistence.setSkillCatalogContextProvider(() => 'Synthetic catalog');
          const task = persistence.createTask('Preview', false, project.id);
          const owner = startExecutingTurn(persistence, task.id);
          const now = new Date().toISOString();
          persistence.createBackgroundActivity({
            id: 'activity',
            taskId: task.id,
            ownerThreadId: task.id,
            ownerTurnId: owner.turnId,
            kind: 'scheduler',
            wakePolicy,
            requiredCapabilities: [],
            volumeQuotaBytes: 10_000,
            createdAt: now,
          });
          persistence.transitionBackgroundActivity('activity', 'running', now);
          persistence.changeStage(task.id, owner.turnId, 'synthesizing');
          persistence.completeTurn(task.id, owner.turnId, 'completed');
          const preview = () => persistence.previewTurn(task.id, 'fixture', [], []);
          expect(preview().historyUncertain).toBe(wakePolicy !== 'manual');
          persistence.completeBackgroundActivity({
            activityId: 'activity',
            completionId: 'completion',
            outcome: 'completed',
            payload: 'synthetic result',
            outputCursor: 1,
            completedAt: now,
          });
          const db = Reflect.get(persistence, 'db') as Database.Database;
          const changes = () => db.prepare('SELECT total_changes() AS n').get();
          const before = changes();
          const projected = preview();
          expect(projected.historyUncertain).toBe(false);
          expect(
            projected.context.fragments.some((f) => f.content.includes('synthetic result')),
          ).toBe(wakePolicy !== 'manual');
          expect(projected.context.projectItems.map((item) => item.content)).toEqual([
            'Synthetic rule',
          ]);
          expect(persistence.listBackgroundCompletions(task.id)[0]?.state).toBe('persisted');
          expect(changes()).toEqual(before);
          const actual = persistence.startTurn(task.id, 'fixture');
          const sealed = persistence.prepareContext(task.id, actual.turnId);
          expect(projected.context.fragments.map((f) => f.content)).toEqual(
            sealed.fragments.map((f) => f.content),
          );
          expect(projected.context.projectItems.map((f) => f.content)).toEqual(
            sealed.projectItems.map((f) => f.content),
          );
        } finally {
          persistence.close();
        }
      },
    );

    it('projects the initial context without writing, sealing or starting a turn', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('Preview fixture');
        const db = Reflect.get(persistence, 'db') as Database.Database;
        const changes = () => db.prepare('SELECT total_changes() AS n').get();
        const before = changes();
        const text = '合成入力の確認';
        const preview = persistence.previewTurn(task.id, text, [], []);
        expect(preview.context.usageEvents).toEqual([]);
        expect(persistence.getActiveTurnId(task.id)).toBeNull();
        expect(() => persistence.previewTurn(task.id, text, [], ['unrelated'])).toThrow();
        expect(changes()).toEqual(before);
        const started = persistence.startTurn(task.id, text);
        const sent = persistence.prepareContext(task.id, started.turnId);
        const content = (context: typeof sent) =>
          context.fragments.map(({ source, content, trust }) => ({ source, content, trust }));
        expect(content(preview.context)).toEqual(content(sent));
        expect(preview.context.projectItems).toEqual(sent.projectItems);
        expect(preview.context.fragments.filter((f) => f.content === text)).toHaveLength(1);
      } finally {
        persistence.close();
      }
    });

    it('preserves source snapshots and reads legacy graph rows that predate sources', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Graph source storage');
      const diagram = {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Source storage' },
        components: [{ id: 'api', type: 'backend', label: 'API', pos: [40, 40] }],
        connections: [],
      };
      const first = nextGraphDocument(task.id, diagram, null);
      persistence.saveGraphDocument(first, 0);
      const source = {
        id: randomUUID(),
        elementKind: 'node' as const,
        elementId: 'api',
        rootId: 'root-a',
        rootIdentityDigest: 'a'.repeat(64),
        path: 'code.ts',
        lineStart: 1,
        lineEnd: 1,
        contentHash: 'b'.repeat(64),
        excerpt: 'const value = 1;',
        excerptHash: createHash('sha256').update('const value = 1;').digest('hex'),
        observedAt: '2026-09-11T00:00:00Z',
      };
      const second = nextGraphDocument(task.id, diagram, first, [source]);
      persistence.saveGraphDocument(second, 1);
      persistence.close();
      const raw = new Database(path);
      const { sources: _sources, ...legacy } = first;
      raw
        .prepare(
          'UPDATE graph_document_versions SET document_json = ? WHERE task_id = ? AND render_revision = 1',
        )
        .run(JSON.stringify(legacy), task.id);
      raw.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphDocumentVersion(task.id, 1)).toEqual(first);
      expect(reopened.getGraphDocument(task.id)).toEqual(second);
      reopened.close();
    });
    it('persists graph failures and recovers only unfinished generation attempts', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Generation lifecycle');
      const diagram = {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Saved' },
        components: [{ id: 'api', type: 'backend', label: 'API', pos: [40, 40] }],
        connections: [],
      };
      const first = nextGraphDocument(task.id, diagram, null);
      persistence.saveGraphDocument(first, 0);
      const canceled = persistence.beginGraphGeneration(task.id, 'Canceled', 1);
      persistence.cancelGraphGeneration(task.id, canceled.id);
      const candidate = nextGraphDocument(
        task.id,
        { ...diagram, meta: { title: 'Replacement' } },
        first,
      );
      expect(() => persistence.saveGraphDocument(candidate, 1, canceled.id)).toThrow();
      expect(persistence.getGraphDocument(task.id)).toEqual(first);
      persistence.finishGraphGeneration(task.id, canceled.id, 'canceled', null);
      const rejected = persistence.beginGraphGeneration(task.id, 'Rejected', 1);
      expect(() =>
        persistence.finishGraphGeneration(task.id, canceled.id, 'failed', 'publish'),
      ).toThrow();
      const failed = persistence.finishGraphGeneration(task.id, rejected.id, 'failed', 'check');
      persistence.close();
      let reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphGeneration(task.id)).toEqual(failed);
      expect(reopened.getGraphDocument(task.id)).toEqual(first);
      const unfinished = reopened.beginGraphGeneration(task.id, 'Unfinished', 1);
      reopened.close();
      reopened = new SqlitePersistenceClient(path);
      const interrupted = reopened.getGraphGeneration(task.id)!;
      expect(interrupted).toMatchObject({
        id: unfinished.id,
        state: 'interrupted',
        sequence: unfinished.sequence + 1,
      });
      reopened.close();
      reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphGeneration(task.id)).toEqual(interrupted);
      const successful = reopened.beginGraphGeneration(task.id, 'Replacement', 1);
      reopened.saveGraphDocument(candidate, 1, successful.id);
      reopened.close();
      reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphGeneration(task.id)).toMatchObject({
        id: successful.id,
        state: 'succeeded',
        resultRenderRevision: 2,
      });
      expect(reopened.getGraphDocument(task.id)).toEqual(candidate);
      reopened.close();
    });

    it('adds generation state to a v84 graph database without changing saved versions', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Existing graph');
      const document = nextGraphDocument(
        task.id,
        {
          schema_version: 1,
          diagram_type: 'architecture',
          meta: { title: 'Existing' },
          components: [{ id: 'api', type: 'backend', label: 'API', pos: [40, 40] }],
          connections: [],
        },
        null,
      );
      persistence.saveGraphDocument(document, 0);
      persistence.close();
      const old = new Database(path);
      old.exec(
        'DROP TABLE graph_generation_status; DELETE FROM schema_migrations WHERE version = 85;',
      );
      old.close();
      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getGraphDocument(task.id)).toEqual(document);
      expect(migrated.getGraphGeneration(task.id)).toBeNull();
      migrated.close();
    });

    it('persists graph history, rejects stale writes and restores semantic revisions', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Graph owner');
      const other = persistence.createTask('Other graph');
      const diagram = {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Plan' },
        components: [{ id: 'service', type: 'backend', label: 'Service', pos: [40, 40] }],
        connections: [],
      };
      const first = nextGraphDocument(task.id, diagram, null);
      persistence.saveGraphDocument(first, 0);
      const redraw = nextGraphDocument(
        task.id,
        {
          ...diagram,
          components: [{ ...diagram.components[0]!, pos: [200, 100] }],
        },
        first,
      );
      persistence.saveGraphDocument(redraw, 1);
      const revised = nextGraphDocument(
        task.id,
        { ...diagram, meta: { title: 'Revised plan' } },
        redraw,
        [],
        [
          {
            elementKind: 'node',
            elementId: 'service',
            basis: 'proposed',
            rationale: 'New service boundary',
          },
        ],
      );
      persistence.saveGraphDocument(revised, 2);
      expect(() => persistence.saveGraphDocument(revised, 2)).toThrow('revision conflict');
      expect(persistence.getGraphDocument(other.id)).toBeNull();
      expect(persistence.getGraphDocumentVersion(task.id, 1)).toEqual(first);
      expect(persistence.getGraphDocumentVersion(other.id, 1)).toBeNull();
      expect(persistence.getGraphDocumentVersion(task.id, 999)).toBeNull();
      expect(persistence.listGraphDocumentVersions(task.id, 1, 3)).toEqual([redraw]);
      expect(() => persistence.listGraphDocumentVersions(task.id, 25, -1)).toThrow('cursor');
      expect(
        persistence
          .listGraphDocumentVersions(task.id)
          .map((doc) => [doc.renderRevision, doc.semanticRevision]),
      ).toEqual([
        [3, 2],
        [2, 1],
        [1, 1],
      ]);
      expect(() =>
        persistence.saveGraphDocument({ ...revised, taskId: 'missing-task' }, 0),
      ).toThrow();
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphDocument(task.id)).toEqual(revised);
      expect(reopened.listGraphDocumentVersions(task.id)).toHaveLength(3);
      reopened.close();
      const db = new Database(path);
      db.pragma('foreign_keys = ON');
      db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
      expect(db.prepare('SELECT COUNT(*) AS count FROM graph_document_versions').get()).toEqual({
        count: 0,
      });
      expect(db.pragma('foreign_key_check')).toEqual([]);
      db.close();
    });

    it('pages saved graph history without skipping or repeating versions', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('History pages');
      const diagram = {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Version 1' },
        components: [{ id: 'api', type: 'backend', label: 'API', pos: [40, 40] }],
        connections: [],
      };
      let document = nextGraphDocument(task.id, diagram, null);
      persistence.saveGraphDocument(document, 0);
      for (let revision = 2; revision <= 30; revision++) {
        document = nextGraphDocument(
          task.id,
          { ...diagram, meta: { title: `Version ${revision}` } },
          document,
        );
        persistence.saveGraphDocument(document, revision - 1);
      }
      const run = vi.fn(async () => '');
      const service = new GraphRenderService({
        store: persistence,
        vendorRoot: '/unused',
        workRoot: '/unused',
        workerPath: '/unused',
        parentOrigin: 'app://bundle',
        run,
      });
      const first = service.history({ taskId: task.id });
      expect(first.versions).toHaveLength(25);
      expect(first.nextBeforeRenderRevision).toBe(6);
      const second = service.history({
        taskId: task.id,
        beforeRenderRevision: first.nextBeforeRenderRevision,
      });
      expect(second.nextBeforeRenderRevision).toBeNull();
      expect([...first.versions, ...second.versions].map((entry) => entry.renderRevision)).toEqual(
        Array.from({ length: 30 }, (_, index) => 30 - index),
      );
      expect(
        service.compare({ taskId: task.id, beforeRenderRevision: 1, afterRenderRevision: 30 })
          .changes[0]?.fields,
      ).toEqual([{ name: 'title', before: 'Version 1', after: 'Version 30' }]);
      expect(run).not.toHaveBeenCalled();
      await service.dispose();
      persistence.close();
    });

    it('adds graph storage to the v82 database without changing existing tasks', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Before graph storage');
      persistence.close();
      const old = new Database(path);
      old.exec(
        'DROP TABLE graph_generation_status; DROP TABLE graph_document_versions; DELETE FROM schema_migrations WHERE version IN (84, 85);',
      );
      old.close();
      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getTask(task.id).title).toBe('Before graph storage');
      expect(migrated.getGraphDocument(task.id)).toBeNull();
      migrated.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getGraphDocument(task.id)).toBeNull();
      reopened.close();
      const verified = new Database(path);
      expect(
        verified
          .prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 84')
          .get(),
      ).toEqual({ count: 1 });
      expect(verified.pragma('foreign_key_check')).toEqual([]);
      verified.close();
    });

    it('migrates and owns image attachment drafts by Task', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('attachment owner');
      const otherTask = persistence.createTask('other task');
      const bytes = Buffer.from('canonical-image-bytes');

      const created = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'diagram.png',
        mimeType: 'image/png',
        bytes,
        createdAt: '2026-08-05T00:00:00.000Z',
      });
      expect(persistence.listDraftImageAttachments(task.id)).toEqual([created]);
      expect(persistence.listDraftImageAttachments(otherTask.id)).toEqual([]);
      expect(() => persistence.removeDraftImageAttachment(otherTask.id, created.id)).toThrow(
        NotFoundError,
      );
      // Thumbnail reads are Task-owned like every other draft operation, and an unknown draft is
      // absent rather than an error the Composer would have to special-case.
      expect(persistence.readDraftImageAttachment(task.id, created.id)).toEqual({
        metadata: created,
        bytes,
      });
      expect(persistence.readDraftImageAttachment(otherTask.id, created.id)).toBeNull();
      expect(persistence.readDraftImageAttachment(task.id, otherTask.id)).toBeNull();

      for (let index = 1; index < 4; index += 1)
        persistence.createDraftImageAttachment({
          taskId: task.id,
          fileName: `diagram-${index}.png`,
          mimeType: 'image/png',
          bytes,
        });
      expect(() =>
        persistence.createDraftImageAttachment({
          taskId: task.id,
          fileName: 'fifth.png',
          mimeType: 'image/png',
          bytes,
        }),
      ).toThrow(ImageAttachmentLimitError);

      const aggregateTask = persistence.createTask('aggregate limit');
      for (let index = 0; index < 3; index += 1)
        persistence.createDraftImageAttachment({
          taskId: aggregateTask.id,
          fileName: `large-${index}.png`,
          mimeType: 'image/png',
          bytes: Buffer.alloc(5 * 1024 * 1024, index),
        });
      expect(() =>
        persistence.createDraftImageAttachment({
          taskId: aggregateTask.id,
          fileName: 'overflow.png',
          mimeType: 'image/png',
          bytes: Buffer.alloc(2 * 1024 * 1024),
        }),
      ).toThrow(ImageAttachmentLimitError);

      persistence.removeDraftImageAttachment(task.id, created.id);
      expect(persistence.listDraftImageAttachments(task.id)).toHaveLength(3);
      persistence.close();

      const db = new Database(path);
      db.pragma('foreign_keys = ON');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('foreign_key_list(image_attachments)')).toHaveLength(3);
      expect(
        db.prepare('SELECT sha256 FROM image_attachments WHERE task_id = ? LIMIT 1').get(task.id),
      ).toEqual({ sha256: createHash('sha256').update(bytes).digest('hex') });
      db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
      expect(
        db
          .prepare('SELECT COUNT(*) AS count FROM image_attachments WHERE task_id = ?')
          .get(task.id),
      ).toEqual({ count: 0 });
      db.close();
    });

    it('rejects malformed attachment hashes at the v67 database boundary', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('hash constraint');
      persistence.close();
      const db = new Database(path);
      expect(() =>
        db
          .prepare(
            `INSERT INTO image_attachments(
               id, task_id, message_id, state, file_name, mime_type,
               byte_length, sha256, bytes, created_at
             ) VALUES (?, ?, NULL, 'draft', ?, 'image/png', 1, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            task.id,
            'bad.png',
            'z'.repeat(64),
            Buffer.from('x'),
            '2026-08-05T00:00:00.000Z',
          ),
      ).toThrow(/CHECK constraint failed/);
      db.close();
    });

    it('applies the image attachment migrations from v66 and reopens idempotently', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('v63 attachment migration');
      persistence.close();
      const downgraded = new Database(path);
      downgraded.pragma('foreign_keys = OFF');
      downgraded.exec(`
        DROP TABLE image_attachments;
        DROP INDEX messages_id_task_unique;
        DELETE FROM schema_migrations WHERE version IN (67, 68);
      `);
      downgraded.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.listDraftImageAttachments(task.id)).toEqual([]);
      migrated.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listDraftImageAttachments(task.id)).toEqual([]);
      reopened.close();
    });

    it('upgrades an existing v67 image attachment database without losing drafts', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('v64 attachment migration');
      const attachment = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'preserved.png',
        mimeType: 'image/png',
        bytes: Buffer.from('canonical'),
      });
      persistence.close();

      const downgraded = new Database(path);
      downgraded.exec(`
        DROP TRIGGER image_attachments_state_insert_guard;
        DROP TRIGGER image_attachments_state_update_guard;
        DROP INDEX image_attachments_message_ordinal_idx;
        ALTER TABLE image_attachments DROP COLUMN message_ordinal;
        DELETE FROM schema_migrations WHERE version = 68;
      `);
      downgraded.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.listDraftImageAttachments(task.id)).toEqual([attachment]);
      migrated.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listDraftImageAttachments(task.id)).toEqual([attachment]);
      reopened.close();
    });

    it('fails the v68 migration closed when a v67 database contains unordered message rows', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('v64 unordered accepted attachment');
      const attachment = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'ambiguous.png',
        mimeType: 'image/png',
        bytes: Buffer.from('canonical'),
      });
      persistence.startTurn(task.id, 'legacy owner');
      const messageId = persistence.listMessages(task.id)[0]!.id;
      persistence.close();

      const downgraded = new Database(path);
      downgraded.exec(`
        DROP TRIGGER image_attachments_state_insert_guard;
        DROP TRIGGER image_attachments_state_update_guard;
        DROP INDEX image_attachments_message_ordinal_idx;
        ALTER TABLE image_attachments DROP COLUMN message_ordinal;
        DELETE FROM schema_migrations WHERE version = 68;
      `);
      downgraded
        .prepare(`UPDATE image_attachments SET state = 'message', message_id = ? WHERE id = ?`)
        .run(messageId, attachment.id);
      downgraded.close();

      expect(() => new SqlitePersistenceClient(path)).toThrow(/CHECK constraint failed/);
      const preserved = new Database(path, { readonly: true });
      expect(
        preserved.prepare('SELECT version FROM schema_migrations WHERE version = 68').get(),
      ).toBeUndefined();
      expect(
        preserved
          .prepare('SELECT state, message_id FROM image_attachments WHERE id = ?')
          .get(attachment.id),
      ).toEqual({ state: 'message', message_id: messageId });
      expect(preserved.pragma('table_info(image_attachments)')).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'message_ordinal' })]),
      );
      expect(preserved.pragma('foreign_key_check')).toEqual([]);
      preserved.close();
    });

    it('atomically binds same-Task drafts to direct Turn history and restart events', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('accept attachments');
      const other = persistence.createTask('other');
      const first = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'first.png',
        mimeType: 'image/png',
        bytes: Buffer.from('canonical-first'),
        createdAt: '2026-08-05T00:00:00.000Z',
      });
      const second = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'second.webp',
        mimeType: 'image/webp',
        bytes: Buffer.from('canonical-second'),
        createdAt: '2026-08-05T00:00:01.000Z',
      });
      expect(persistence.readMessageImageAttachment(task.id, first.id)).toBeNull();
      persistence.setTaskModelSelection(task.id, {
        connectionId: 'builtin:codex-cli',
        requestedProvider: 'openai',
        requestedModel: 'gpt-5.6-sol',
      });

      const started = persistence.startTurn(
        task.id,
        '画像を確認して',
        [],
        false,
        [second.id, first.id],
        (selection) => {
          expect(selection).toEqual({
            taskId: task.id,
            modelSelection: {
              connectionId: 'builtin:codex-cli',
              requestedProvider: 'openai',
              requestedModel: 'gpt-5.6-sol',
            },
            runtimeKind: 'codex',
            model: 'gpt-5.6-sol',
          });
          return true;
        },
      );
      expect(persistence.listDraftImageAttachments(task.id)).toEqual([]);
      expect(persistence.listMessages(task.id)[0]).toMatchObject({
        attachments: [{ id: second.id }, { id: first.id }],
      });
      expect(started.event).toMatchObject({
        type: 'turn.accepted',
        userMessage: { attachments: [{ id: second.id }, { id: first.id }] },
      });
      expect(persistence.getAcceptedImageAttachments(task.id, started.turnId)).toEqual([
        expect.objectContaining({
          id: second.id,
          sha256: createHash('sha256').update('canonical-second').digest('hex'),
          bytes: Buffer.from('canonical-second'),
        }),
        expect.objectContaining({
          id: first.id,
          sha256: createHash('sha256').update('canonical-first').digest('hex'),
          bytes: Buffer.from('canonical-first'),
        }),
      ]);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listMessages(task.id)[0]?.attachments).toEqual([
        expect.objectContaining({ id: second.id, fileName: 'second.webp' }),
        expect.objectContaining({ id: first.id, fileName: 'first.png' }),
      ]);
      expect(reopened.readMessageImageAttachment(task.id, first.id)?.bytes).toEqual(
        Buffer.from('canonical-first'),
      );
      expect(reopened.readMessageImageAttachment(other.id, first.id)).toBeNull();
      expect(reopened.readDraftImageAttachment(task.id, first.id)).toBeNull();
      expect(
        reopened.listEventsAfter(task.id, 0).find(({ type }) => type === 'turn.accepted'),
      ).toMatchObject({ userMessage: { attachments: [{ id: second.id }, { id: first.id }] } });
      expect(
        reopened.getAcceptedImageAttachments(task.id, started.turnId).map(({ id }) => id),
      ).toEqual([second.id, first.id]);
      const tamper = new Database(path);
      tamper
        .prepare('UPDATE image_attachments SET bytes = ? WHERE id = ?')
        .run(Buffer.from('corrupted-second'), second.id);
      expect(reopened.readMessageImageAttachment(task.id, second.id)).toBeNull();
      expect(() => reopened.getAcceptedImageAttachments(task.id, started.turnId)).toThrow(
        ImageAttachmentAcceptanceError,
      );
      tamper
        .prepare('UPDATE image_attachments SET bytes = ? WHERE id = ?')
        .run(Buffer.from('canonical-second'), second.id);
      tamper.prepare('DELETE FROM image_attachments WHERE id = ?').run(first.id);
      tamper.close();
      expect(reopened.listMessages(task.id)[0]?.attachments.map((item) => item.fileName)).toEqual([
        'second.webp',
        'first.png',
      ]);
      expect(reopened.readMessageImageAttachment(task.id, first.id)).toBeNull();
      expect(() => reopened.getAcceptedImageAttachments(task.id, started.turnId)).toThrow(
        ImageAttachmentAcceptanceError,
      );
      reopened.close();
    });

    it('rejects unsupported, duplicate, cross-Task, and tampered attachment acceptance', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('attachment refusal');
      const otherTask = persistence.createTask('other attachment owner');
      const attachment = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'owned.png',
        mimeType: 'image/png',
        bytes: Buffer.from('canonical'),
      });

      expect(() =>
        persistence.startTurn(task.id, 'unsupported', [], false, [attachment.id], () => false),
      ).toThrow(ImageAttachmentAcceptanceError);
      const staleSelection = persistence.getTaskModelSelection(task.id);
      persistence.setTaskModelSelection(task.id, {
        connectionId: 'builtin:claude-cli',
        requestedProvider: 'anthropic',
        requestedModel: 'claude-sonnet-5',
      });
      expect(() =>
        persistence.startTurn(
          task.id,
          'selection changed',
          [],
          false,
          [attachment.id],
          (current) => JSON.stringify(current.modelSelection) === JSON.stringify(staleSelection),
        ),
      ).toThrow(ImageAttachmentAcceptanceError);
      expect(() =>
        persistence.startTurn(task.id, 'validator failed', [], false, [attachment.id], () => {
          throw new Error('readiness snapshot expired');
        }),
      ).toThrow(/readiness snapshot expired/);
      expect(() =>
        persistence.startTurn(
          task.id,
          'duplicate',
          [],
          false,
          [attachment.id, attachment.id],
          () => true,
        ),
      ).toThrow();
      expect(() =>
        persistence.startTurn(otherTask.id, 'cross task', [], false, [attachment.id], () => true),
      ).toThrow(ImageAttachmentAcceptanceError);
      expect(persistence.listMessages(task.id)).toEqual([]);
      expect(persistence.listMessages(otherTask.id)).toEqual([]);
      expect(persistence.listDraftImageAttachments(task.id)).toEqual([attachment]);

      const tamper = new Database(path);
      tamper
        .prepare('UPDATE image_attachments SET bytes = ? WHERE id = ?')
        .run(Buffer.from('corrupted'), attachment.id);
      tamper.close();
      expect(() =>
        persistence.startTurn(task.id, 'tampered', [], false, [attachment.id], () => true),
      ).toThrow(ImageAttachmentAcceptanceError);
      expect(persistence.listMessages(task.id)).toEqual([]);
      persistence.close();
    });

    it('rolls attachment ownership back when a later Turn insert fails', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('attachment rollback');
      const attachment = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'rollback.png',
        mimeType: 'image/png',
        bytes: Buffer.from('canonical'),
      });
      const triggerDb = new Database(path);
      triggerDb.exec(`
        CREATE TRIGGER fail_attachment_turn_insert
        BEFORE INSERT ON turns BEGIN
          SELECT RAISE(ABORT, 'injected turn failure');
        END;
      `);
      triggerDb.close();

      expect(() =>
        persistence.startTurn(task.id, 'rollback', [], false, [attachment.id], () => true),
      ).toThrow(/injected turn failure/);
      expect(persistence.listDraftImageAttachments(task.id)).toEqual([attachment]);
      expect(persistence.listMessages(task.id)).toEqual([]);
      persistence.close();
    });

    it('preserves a saved draft and used Skill when applying v110', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('saved selections');
      const selection = {
        connectionId: 'builtin:antigravity-cli',
        requestedProvider: 'antigravity',
        requestedModel: 'gemini-test',
      };
      persistence.setTaskModelSelection(task.id, selection);
      expect(persistence.getTaskLeader(task.id).modelSelection).toEqual(selection);
      const turn = persistence.startTurn(task.id, 'saved selections');
      persistence.close();
      const before = new Database(path);
      before
        .prepare('INSERT INTO task_draft_skill_bindings VALUES (?, 1, ?, ?, ?, ?)')
        .run(task.id, 'created', 'test', 'a'.repeat(64), 'chat');
      before
        .prepare('INSERT INTO turn_skill_bindings VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          turn.turnId,
          'created',
          'test',
          'a'.repeat(64),
          'chat',
          'Test',
          'description',
          'instructions',
          'skills/test',
          null,
          null,
          'args',
        );
      before.exec(
        "DELETE FROM schema_migrations WHERE version = 110; DELETE FROM provider_connections WHERE id = 'builtin:cursor-cli'",
      );
      before
        .prepare(
          "UPDATE agents SET connection_id = 'builtin:codex-cli', requested_provider = 'openai' WHERE kind = 'leader'",
        )
        .run();
      before
        .prepare(
          "UPDATE agent_threads SET connection_id = 'builtin:codex-cli', requested_provider = 'openai'",
        )
        .run();
      const draft = before.prepare('SELECT * FROM task_draft_skill_bindings').all();
      const used = before.prepare('SELECT * FROM turn_skill_bindings').all();
      before.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTaskLeader(task.id).modelSelection).toEqual(selection);
      expect(reopened.getTurnSkills(task.id, turn.turnId)[0]?.activationPolicy).toBe('manual');
      reopened.close();
      const after = new Database(path);
      expect(after.prepare('SELECT * FROM task_draft_skill_bindings').all()).toEqual(draft);
      expect(after.prepare('SELECT * FROM turn_skill_bindings').all()).toEqual(used);
      expect(after.pragma('foreign_key_check')).toEqual([]);
      after.close();
    });

    it('seeds stable built-in CLI connections and restores them from SQLite', () => {
      const { persistence, path } = createPersistence();

      expect(persistence.listProviderConnections()).toEqual([
        expect.objectContaining({
          id: 'builtin:claude-cli',
          providerId: 'anthropic',
          runtimeKind: 'builtin_cli',
          displayName: 'Claude CLI',
          enabled: true,
        }),
        expect.objectContaining({
          id: 'builtin:antigravity-cli',
          providerId: 'antigravity',
          runtimeKind: 'builtin_cli',
          displayName: 'Antigravity',
          enabled: true,
          secretReference: null,
        }),
        expect.objectContaining({
          id: 'builtin:cursor-cli',
          providerId: 'cursor',
          runtimeKind: 'builtin_cli',
          enabled: true,
        }),
        expect.objectContaining({
          id: 'builtin:codex-cli',
          providerId: 'openai',
          runtimeKind: 'builtin_cli',
          displayName: 'Codex CLI',
          enabled: true,
        }),
        expect.objectContaining({
          id: 'builtin:opencode-cli',
          providerId: 'opencode',
          runtimeKind: 'builtin_cli',
          displayName: 'OpenCode',
          enabled: true,
          secretReference: null,
        }),
        expect.objectContaining({
          id: 'builtin:grok-cli',
          providerId: 'xai',
          runtimeKind: 'builtin_cli',
          displayName: 'Grok CLI',
          enabled: true,
        }),
      ]);
      expect(persistence.getProviderConnection('builtin:codex-cli')).toEqual(
        expect.objectContaining({
          id: 'builtin:codex-cli',
          providerId: 'openai',
        }),
      );
      expect(() => persistence.getProviderConnection('missing:connection')).toThrow(NotFoundError);
      const secretReference = 'provider-secret:123e4567-e89b-42d3-a456-426614174000';
      expect(
        persistence.setProviderConnectionSecretReference('builtin:codex-cli', secretReference),
      ).toMatchObject({ id: 'builtin:codex-cli', secretReference });

      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listProviderConnections().map(({ id }) => id)).toEqual([
        'builtin:claude-cli',
        'builtin:antigravity-cli',
        'builtin:cursor-cli',
        'builtin:codex-cli',
        'builtin:opencode-cli',
        'builtin:grok-cli',
      ]);
      expect(reopened.getProviderConnection('builtin:codex-cli').secretReference).toBe(
        secretReference,
      );
      reopened.close();
    });

    it('backfills legacy built-in identity without inferring resolved model', () => {
      const { persistence, path } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-sol');
      const task = persistence.createTask('legacy codex task');
      const turn = persistence.startTurn(task.id, 'legacy identity');
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
      UPDATE tasks
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      UPDATE turns
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL,
          resolved_provider = NULL, resolved_model = NULL;
      UPDATE agent_threads
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      UPDATE agents
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      DELETE FROM schema_migrations WHERE version = 42;
    `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      const selection = {
        connectionId: 'builtin:codex-cli',
        requestedProvider: 'openai',
        requestedModel: 'gpt-5.6-sol',
      };
      expect(migrated.getTaskModelSelection(task.id)).toEqual(selection);
      expect(migrated.getTaskLeader(task.id).modelSelection).toEqual(selection);
      expect(migrated.getTurnModelIdentity(task.id, turn.turnId)).toEqual({
        selection,
        resolution: { resolvedProvider: null, resolvedModel: null },
      });
      migrated.close();
    });

    it('migrates mixed Claude, Codex, and unknown-model history idempotently', () => {
      const { persistence, path } = createPersistence();
      persistence.setRuntime('claude');
      persistence.setModel('claude-opus-history');
      const claudeTask = persistence.createTask('legacy Claude');
      const claudeTurn = persistence.startTurn(claudeTask.id, 'Claude history');
      persistence.promoteTaskToTeam(claudeTask.id);

      persistence.setRuntime('codex');
      persistence.setModel('gpt-codex-history');
      const codexTask = persistence.createTask('legacy Codex');
      const codexTurn = persistence.startTurn(codexTask.id, 'Codex history');
      persistence.promoteTaskToTeam(codexTask.id);

      persistence.setRuntime('claude');
      persistence.setModel('legacy-model-id-that-is-not-in-any-catalog');
      const unknownTask = persistence.createTask('legacy unknown model');
      const unknownTurn = persistence.startTurn(unknownTask.id, 'Unknown model history');
      persistence.promoteTaskToTeam(unknownTask.id);
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
      UPDATE tasks
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      UPDATE turns
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL,
          resolved_provider = NULL, resolved_model = NULL;
      UPDATE agent_threads
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      UPDATE agents
      SET connection_id = NULL, requested_provider = NULL, requested_model = NULL;
      DELETE FROM schema_migrations WHERE version = 42;
    `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getTurnModelIdentity(claudeTask.id, claudeTurn.turnId).selection).toEqual({
        connectionId: 'builtin:claude-cli',
        requestedProvider: 'anthropic',
        requestedModel: 'claude-opus-history',
      });
      expect(migrated.getTurnModelIdentity(codexTask.id, codexTurn.turnId).selection).toEqual({
        connectionId: 'builtin:codex-cli',
        requestedProvider: 'openai',
        requestedModel: 'gpt-codex-history',
      });
      expect(migrated.getTurnModelIdentity(unknownTask.id, unknownTurn.turnId).selection).toEqual({
        connectionId: 'builtin:claude-cli',
        requestedProvider: 'anthropic',
        requestedModel: 'legacy-model-id-that-is-not-in-any-catalog',
      });
      expect(migrated.getTaskLeader(claudeTask.id).modelSelection.connectionId).toBe(
        'builtin:claude-cli',
      );
      expect(migrated.getTaskLeader(codexTask.id).modelSelection.connectionId).toBe(
        'builtin:codex-cli',
      );
      migrated.close();

      // Reopening after every migration row is present is the idempotency fixture: it must preserve
      // the exact unknown value rather than trying to curate or replace it on a second pass.
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTaskModelSelection(unknownTask.id)?.requestedModel).toBe(
        'legacy-model-id-that-is-not-in-any-catalog',
      );
      expect(reopened.getTeamByTask(claudeTask.id)).not.toBeNull();
      expect(reopened.getTeamByTask(codexTask.id)).not.toBeNull();
      reopened.close();
    });

    it('allows only external Provider rate limits to be lowered', () => {
      const { persistence } = createPersistence();
      const now = new Date().toISOString();
      const external = persistence.createProviderConnection({
        id: 'connection:rate-limit-test',
        providerId: 'openai',
        runtimeKind: 'official_api',
        displayName: 'Rate limit test',
        enabled: true,
        secretReference: null,
        verification: {
          status: 'unverified',
          verifiedAt: null,
          expiresAt: null,
          message: null,
        },
        rateLimit: {
          mode: 'auto',
          maxConcurrentRequests: 2,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: now,
        updatedAt: now,
      });

      expect(
        persistence.lowerProviderConnectionRateLimits(external.id, {
          maxConcurrentRequests: 1,
          requestsPerMinute: 30,
        }),
      ).toMatchObject({
        rateLimit: {
          mode: 'manual',
          maxConcurrentRequests: 1,
          requestsPerMinute: 30,
        },
      });
      expect(() =>
        persistence.lowerProviderConnectionRateLimits(external.id, {
          maxConcurrentRequests: 2,
        }),
      ).toThrow('can only be lowered');
      expect(() =>
        persistence.lowerProviderConnectionRateLimits('builtin:codex-cli', {
          maxConcurrentRequests: 1,
        }),
      ).toThrow('Built-in CLI concurrency');
      persistence.close();
    });

    it('persists an Ollama Connection model-release opt-out without enabling other Providers', () => {
      const { persistence } = createPersistence();
      const now = new Date().toISOString();
      const create = (providerId: string, automaticModelRelease: boolean) =>
        persistence.createProviderConnection({
          id: `${providerId}:model-release-test`,
          providerId,
          runtimeKind: 'openai_compatible',
          displayName: providerId,
          enabled: true,
          automaticModelRelease,
          secretReference: null,
          verification: {
            status: 'unverified',
            verifiedAt: null,
            expiresAt: null,
            message: null,
          },
          rateLimit: {
            mode: 'auto',
            maxConcurrentRequests: 2,
            requestsPerMinute: null,
            tokensPerMinute: null,
            lastObservedRateLimitHeaders: null,
          },
          createdAt: now,
          updatedAt: now,
        });
      const ollama = create('ollama', true);
      const localAi = create('localai', false);

      expect(
        persistence.setProviderConnectionAutomaticModelRelease(ollama.id, false),
      ).toMatchObject({ automaticModelRelease: false });
      expect(persistence.getProviderConnection(localAi.id)).toMatchObject({
        automaticModelRelease: false,
      });
      expect(() =>
        persistence.setProviderConnectionAutomaticModelRelease(localAi.id, true),
      ).toThrow('only configurable for Ollama');
      persistence.close();
    });
  });

class PersistenceTestArtifacts implements EditArtifactRepository {
  readonly values = new Map<string, Buffer>();
  async put(input: { owner: EditArtifactOwner; bytes: Buffer }): Promise<EditArtifactRef> {
    const reference = createEditArtifactReference(input.owner, input.bytes);
    this.values.set(reference.artifactId, Buffer.from(input.bytes));
    return reference;
  }
  async read(reference: EditArtifactRef): Promise<Buffer> {
    const bytes = this.values.get(reference.artifactId);
    if (bytes === undefined) throw new Error('artifact missing');
    return Buffer.from(bytes);
  }
  async release(reference: EditArtifactRef): Promise<void> {
    this.values.delete(reference.artifactId);
  }
}

/** Walks a freshly-started Turn through the stage machine to a clean completion. */
function finishTurn(persistence: SqlitePersistenceClient, taskId: string, turnId: string) {
  for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
    persistence.changeStage(taskId, turnId, stage);
  persistence.completeTurn(taskId, turnId, 'completed');
}

function startExecutingTurn(persistence: SqlitePersistenceClient, taskId: string) {
  const started = persistence.startTurn(taskId, 'approval test');
  persistence.changeStage(taskId, started.turnId, 'understanding');
  persistence.changeStage(taskId, started.turnId, 'planning');
  persistence.changeStage(taskId, started.turnId, 'executing');
  return started;
}

it('binds a prepared command to its Task, Turn and call without starting it', () => {
  const { persistence } = createPersistence();
  try {
    const taskId = persistence.createTask('Progress').id;
    const { turnId } = startExecutingTurn(persistence, taskId);
    const id = '4d202f2d-fc19-4532-9e6c-1b8242b2d72f';
    const callId = 'external-fixture';
    persistence.prepareCommand({
      id,
      taskId,
      turnId,
      callId,
      spec: createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'd'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: tmpdir(), identityDigest: 'e'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      }),
      purpose: 'fixture',
      risk: 'low',
      createdAt: '2026-07-23T00:00:01.000Z',
    });
    expect(persistence.preparedCommandId(taskId, turnId, callId)).toBe(id);
    expect(persistence.preparedCommandId('other', turnId, callId)).toBeUndefined();
    expect(persistence.preparedCommandId(taskId, 'old', callId)).toBeUndefined();
    expect(persistence.preparedCommandId(taskId, turnId, 'different')).toBeUndefined();
    expect(persistence.getCommand(id)).toMatchObject({ state: 'prepared', pid: null });
  } finally {
    persistence.close();
  }
});

it('restores Provider progress at the event cut without interpreting earlier text or another task', () => {
  const { persistence } = createPersistence();
  try {
    const taskId = persistence.createTask('Progress').id;
    const { turnId } = startExecutingTurn(persistence, taskId);
    const other = persistence.createTask('Other').id;
    startExecutingTurn(persistence, other);
    expect(persistence.snapshot(taskId).activeTurn?.progress).toBeUndefined();
    const cut = persistence.snapshot(taskId).lastSeq;
    persistence.recordTurnProgress(taskId, turnId, { round: 1, phase: 'waiting' });
    persistence.recordTurnProgress(taskId, turnId, { round: 1, phase: 'generating' });
    persistence.appendDelta(taskId, turnId, 'message', 'before');
    const operation = {
      phase: 'operation',
      round: 1,
      kind: 'read',
      id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      state: 'running',
    } as const;
    persistence.recordTurnProgress(taskId, turnId, operation);
    expect(persistence.snapshot(taskId).activeTurn?.progress).toEqual(operation);
    persistence.recordTurnProgress(taskId, turnId, { round: 1, phase: 'idle' });
    const next = persistence.recordTurnProgress(taskId, turnId, { round: 2, phase: 'waiting' });
    const saved = persistence.snapshot(taskId);
    expect(saved.lastSeq).toBe(next?.seq);
    expect(saved.activeTurn).toMatchObject({
      streamedText: 'before',
      progress: { round: 2, phase: 'waiting' },
    });
    expect(persistence.snapshot(other).activeTurn?.progress).toBeUndefined();
    const events = persistence.listEventsAfter(taskId, cut);
    expect(events.map((e) => e.type)).toEqual([
      'turn.progress',
      'turn.progress',
      'message.delta',
      'turn.progress',
      'turn.progress',
      'turn.progress',
    ]);
    expect(events.at(-1)).toEqual(next);
    expect(persistence.recordTurnProgress(taskId, turnId, operation)).toBeNull();
    expect(persistence.snapshot(taskId)).toEqual(saved);
    expect(persistence.listEventsAfter(taskId, saved.lastSeq - 1)).toEqual([next]);
    persistence.changeStage(taskId, turnId, 'synthesizing');
    expect(persistence.recordTurnProgress(taskId, turnId, operation)).toBeNull();
    expect(persistence.snapshot(taskId).activeTurn?.stage).toBe('synthesizing');
    persistence.completeTurn(taskId, turnId, 'completed');
    expect(persistence.recordTurnProgress(taskId, turnId, operation)).toBeNull();
    expect(persistence.snapshot(taskId).activeTurn).toBeNull();
    expect(persistence.listEventsAfter(taskId, cut).some((e) => e.type === 'turn.progress')).toBe(
      false,
    );
  } finally {
    persistence.close();
  }
});

it('invalidates a failed progress record without advancing the sequence or overriding approval', () => {
  const { persistence } = createPersistence();
  try {
    const taskId = persistence.createTask().id;
    const { turnId } = startExecutingTurn(persistence, taskId);
    const current = persistence.recordTurnProgress(taskId, turnId, {
      phase: 'operation',
      round: 1,
      id: randomUUID(),
      kind: 'read',
      state: 'running',
    });
    expect(current?.type).toBe('turn.progress');
    // Invalid at schema validation, but not an older round that would be ignored.
    expect(() =>
      persistence.recordTurnProgress(taskId, turnId, { phase: 'idle', round: 1.5 }),
    ).toThrow();
    expect(persistence.snapshot(taskId).activeTurn?.progress).toBeUndefined();
    expect(persistence.snapshot(taskId).lastSeq).toBe(current?.seq);
    const { event } = persistence.requestApproval(approvalRequest(taskId, turnId));
    expect(
      persistence.recordTurnProgress(taskId, turnId, { round: 2, phase: 'waiting' }),
    ).toBeNull();
    expect(persistence.snapshot(taskId).activeTurn?.stage).toBe('waiting_approval');
    expect(persistence.listEventsAfter(taskId, current!.seq)).toEqual([event]);
  } finally {
    persistence.close();
  }
});

it.each(['allow_once', 'deny'] as const)(
  'preserves the old event format and the next approval after a Provider turn: %s',
  async (decision) => {
    const { persistence, path } = createPersistence();
    const taskId = persistence.createTask('Progress rollback').id;
    const { turnId } = startExecutingTurn(persistence, taskId);
    const cut = persistence.snapshot(taskId).lastSeq;
    try {
      const waiting = persistence.recordTurnProgress(taskId, turnId, {
        round: 1,
        phase: 'waiting',
      });
      const generating = persistence.recordTurnProgress(taskId, turnId, {
        round: 1,
        phase: 'generating',
      });
      expect(persistence.listEventsAfter(taskId, cut)).toEqual([waiting, generating]);
      persistence.appendDelta(taskId, turnId, 'message', 'answer');
      persistence.changeStage(taskId, turnId, 'synthesizing');
      persistence.completeTurn(taskId, turnId, 'completed');
    } finally {
      persistence.close();
    }

    const reopened = new SqlitePersistenceClient(path, verifyTestNativeSession);
    try {
      const next = startExecutingTurn(reopened, taskId);
      const fixture = turnApprovalFixture(reopened, taskId, next.turnId);
      const pending = fixture.call('next').then(
        () => true,
        () => false,
      );
      const card = await fixture.cardFor('next');
      expect(reopened.snapshot(taskId).activeTurn?.progress).toBeUndefined();
      fixture.decide(card, decision);
      // approvals.resolve reads the entire history after settling the pending authorization.
      const history = reopened.listEventsAfter(taskId, 0);
      expect(await pending).toBe(decision === 'allow_once');
      expect(fixture.executions()).toBe(decision === 'allow_once' ? 1 : 0);
      expect(reopened.getApproval(taskId, card.id)).toMatchObject({ state: 'resolved', decision });
      expect(history.filter((e) => e.type === 'approval.resolved')).toEqual([
        expect.objectContaining({ approvalId: card.id, decision }),
      ]);
      expect(history.find((e) => e.type === 'turn.completed')).toMatchObject({
        turnId,
        state: 'completed',
        message: { content: 'answer' },
      });
      expect(history.filter((e) => e.seq > cut && e.seq <= cut + 2)).toEqual(
        [cut + 1, cut + 2].map((seq) => ({
          type: 'stage.changed',
          taskId,
          turnId,
          seq,
          stage: 'executing',
        })),
      );
      expect(history.some((e) => e.type === 'turn.progress')).toBe(false);
    } finally {
      reopened.close();
    }
  },
);

function approvalRequest(taskId: string, turnId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'approval-1',
    taskId,
    turnId,
    itemId: 'item-1',
    callId: 'call-1',
    runtimeInstanceId: 'runtime-1',
    subjectId: 'leader',
    providerName: 'write_file',
    toolId: 'builtin:workspace.write:file@1',
    toolCatalogDigest: 'a'.repeat(64),
    schemaDigest: 'b'.repeat(64),
    specDigest: 'c'.repeat(64),
    policyEpoch: 0,
    capability: 'workspace.write' as const,
    resource: { kind: 'path-prefix' as const, canonicalPath: '/workspace' },
    operation: 'write' as const,
    providerEgress: 'none' as const,
    sandboxProfile: 'workspace-write' as const,
    risk: 'medium' as const,
    reasonUntrusted: 'The requested edit needs workspace write access.',
    display: {
      target: '/workspace/file.txt',
      impact: 'Writes one workspace file',
      execution: 'Write /workspace/file.txt',
    },
    challenge: 'challenge-1',
    expiresAt: '2026-07-22T12:05:00.000Z',
    requestedAt: '2026-07-22T12:00:00.000Z',
    ...overrides,
  };
}

/**
 * The production approval path of one Leader Turn over real SQLite: ApprovalCoordinator behind a
 * ToolBroker whose one tool always needs a card. A Worker call carries the signal its release
 * aborts, as ipc.ts composes it (issue #572).
 */
function turnApprovalFixture(persistence: SqlitePersistenceClient, taskId: string, turnId: string) {
  const published: {
    approval: ReturnType<SqlitePersistenceClient['getApproval']>;
    event: { type?: string; approvalId?: string } | undefined;
  }[] = [];
  const coordinator = new ApprovalCoordinator({
    persistence,
    now: () => '2026-07-22T12:00:00.000Z',
    expiresAt: () => '2026-07-22T13:00:00.000Z',
    getCurrentPolicyEpoch: () => 0,
    isTurnActive: (task, turn) => persistence.getActiveTurnId(task) === turn,
    evaluatePermission: () => 'approval_required',
    publish: (approval, event) =>
      published.push({
        approval: persistence.getApproval(taskId, approval.id),
        event: event as { type?: string; approvalId?: string } | undefined,
      }),
  });
  const registry = new ToolRegistry();
  const definition = createToolDefinition({
    toolId: createToolId({
      provider: 'builtin',
      namespace: 'approval',
      name: 'call',
      version: '1',
    }),
    providerName: 'approval_call',
    kind: 'network',
    schemaVersion: 1,
    inputSchema: { type: 'object' },
    outputSchema: { type: 'string' },
    sideEffect: 'network',
    risk: 'medium',
    requiredCapabilities: ['network.fetch'],
    executionTarget: 'main',
    implementationKind: 'built-in',
    priority: 1,
    workspaceBinding: { kind: 'none' },
    providerCompatibility: ['mock'],
  });
  registry.register(definition);
  const lifecycle: { callId: string; state: string }[] = [];
  const broker = new ToolBroker(
    registry,
    () => 0,
    coordinator.authorizeTool.bind(coordinator),
    ({ callId, state }) => lifecycle.push({ callId, state }),
  );
  let executions = 0;
  broker.registerImplementation({
    toolId: definition.toolId,
    implementationKind: 'built-in',
    execute: () => {
      executions += 1;
      return 'ok';
    },
  });
  broker.startTurn({ taskId, turnId, workspaceId: null, policyEpoch: 0 }, 'mock');
  return {
    coordinator,
    published,
    lifecycle,
    executions: () => executions,
    call: (callId: string, signal?: AbortSignal) =>
      broker.dispatch({
        taskId,
        turnId,
        callId,
        providerName: 'approval_call',
        input: {},
        ...(signal === undefined ? {} : { signal }),
      }),
    cardFor: async (callId: string) => {
      await expect
        .poll(() => published.some(({ approval }) => approval.callId === callId))
        .toBe(true);
      return published.find(({ approval }) => approval.callId === callId)!.approval;
    },
    decide: (
      card: ReturnType<SqlitePersistenceClient['getApproval']>,
      decision: 'allow_once' | 'allow_task' | 'deny',
    ) =>
      coordinator.resolve({
        taskId,
        turnId,
        approvalId: card.id,
        decision,
        expectedRevision: 0,
        challenge: card.challenge,
        operationId: randomUUID(),
      }),
  };
}

function canceledApprovalIds(persistence: SqlitePersistenceClient, taskId: string): string[] {
  return persistence
    .listEventsAfter(taskId, 0)
    .flatMap((event) => (event.type === 'approval.canceled' ? [event.approvalId] : []));
}

/**
 * Writes a `turn_events` row the way a build before #1164 did (`appendEvent`: the type column is
 * the payload's type, the payload carries its seq), straight into the file (Issue #1166).
 */
function insertStoredTurnEvent(
  path: string,
  taskId: string,
  turnId: string | null,
  payload: (seq: number) => Record<string, unknown> & { type: string },
): number {
  const raw = new Database(path);
  try {
    const { seq } = raw
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turn_events WHERE task_id = ?')
      .get(taskId) as { seq: number };
    const event = payload(seq);
    raw
      .prepare(
        'INSERT INTO turn_events(id, task_id, turn_id, seq, schema_version, type, payload_json, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
      )
      .run(
        randomUUID(),
        taskId,
        turnId,
        seq,
        event.type,
        JSON.stringify(event),
        '2026-11-10T00:00:00.000Z',
      );
    return seq;
  } finally {
    raw.close();
  }
}

/** The shapes the removed Computer Use wrote: a late end with no Turn, and a terminated helper. */
function legacyDiscoveryResult(taskId: string, turnId: string | null, seq: number) {
  return {
    type: 'computer_use.discovery_result',
    taskId,
    turnId,
    seq,
    result:
      turnId === null
        ? {
            kind: 'discovery_result',
            late: true,
            taskId,
            turnId: null,
            reason: 'user_stop',
            results: [{ kind: 'terminated', helperGeneration: 1, result: 'terminated_clean' }],
          }
        : {
            kind: 'discovery_result',
            late: false,
            taskId,
            turnId,
            reason: 'user_stop',
            results: [
              { kind: 'terminated', helperGeneration: 2, result: 'terminated_target_suspect' },
              { kind: 'not_submitted' },
            ],
          },
  };
}

if (runsWithElectronAbi)
  describe('turn events stored by a build that had a since-removed feature (issue #1166)', () => {
    it.each([
      { legacy: true, decision: 'allow_once' as const },
      { legacy: true, decision: 'deny' as const },
      { legacy: false, decision: 'allow_once' as const },
      { legacy: false, decision: 'deny' as const },
    ])(
      'finds the decided approval in the history after deciding a card (legacy events: $legacy, $decision)',
      async ({ legacy, decision }) => {
        const created = createPersistence();
        const task = created.persistence.createTask();
        created.persistence.close();
        const legacySeqs: number[] = [];
        if (legacy)
          legacySeqs.push(
            insertStoredTurnEvent(created.path, task.id, null, (seq) =>
              legacyDiscoveryResult(task.id, null, seq),
            ),
          );
        // Opened again as the current build, through its migrations.
        const persistence = new SqlitePersistenceClient(created.path, verifyTestNativeSession);
        try {
          const turn = startExecutingTurn(persistence, task.id);
          if (legacy)
            legacySeqs.push(
              insertStoredTurnEvent(created.path, task.id, turn.turnId, (seq) =>
                legacyDiscoveryResult(task.id, turn.turnId, seq),
              ),
            );
          // Selecting the Task reads its snapshot.
          expect(persistence.snapshot(task.id).activeTurn?.turnId).toBe(turn.turnId);
          const fixture = turnApprovalFixture(persistence, task.id, turn.turnId);
          // Settled either way here, so a failing read below cannot leave it unhandled.
          const pending = fixture.call('call-1').then(
            () => undefined,
            () => undefined,
          );
          const card = await fixture.cardFor('call-1');
          fixture.decide(card, decision);
          // What `approvals.resolve` does right after the coordinator returns: read the history
          // and publish the approval's own `approval.resolved`.
          let history: ReturnType<SqlitePersistenceClient['listEventsAfter']>;
          try {
            history = persistence.listEventsAfter(task.id, 0);
          } finally {
            await pending;
          }
          const resolved = [...history]
            .reverse()
            .find((event) => event.type === 'approval.resolved' && event.approvalId === card.id);
          expect(resolved).toMatchObject({ type: 'approval.resolved', decision });
          expect(persistence.getApproval(task.id, card.id)).toMatchObject({
            state: 'resolved',
            decision,
          });
          expect(fixture.executions()).toBe(decision === 'deny' ? 0 : 1);
          // The removed events are not replayed, but keep their seq: nothing reuses it.
          expect(history.map(({ type }) => type)).not.toContain('computer_use.discovery_result');
          const seqs = history.map(({ seq }) => seq);
          expect(new Set([...seqs, ...legacySeqs]).size).toBe(seqs.length + legacySeqs.length);
          expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
          if (legacy) expect(resolved!.seq).toBeGreaterThan(Math.max(...legacySeqs));
          const latest = persistence.listEventsAfter(task.id, 0).map(({ seq }) => seq);
          expect(persistence.snapshot(task.id).lastSeq).toBe(Math.max(...latest, ...legacySeqs));
        } finally {
          persistence.close();
        }
      },
    );

    it('replays a subscription from before the removed events without them', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      try {
        const turn = startExecutingTurn(persistence, task.id);
        const before = persistence.listEventsAfter(task.id, 0);
        const legacySeq = insertStoredTurnEvent(path, task.id, turn.turnId, (seq) =>
          legacyDiscoveryResult(task.id, turn.turnId, seq),
        );
        persistence.changeStage(task.id, turn.turnId, 'synthesizing');
        const replay = persistence.listEventsAfter(task.id, 0);
        expect(replay.slice(0, before.length)).toEqual(before);
        expect(replay.slice(before.length)).toEqual([
          expect.objectContaining({
            type: 'stage.changed',
            stage: 'synthesizing',
            seq: legacySeq + 1,
          }),
        ]);
        // A subscription that already has everything up to the removed event.
        expect(persistence.listEventsAfter(task.id, legacySeq - 1).map(({ seq }) => seq)).toEqual([
          legacySeq + 1,
        ]);
      } finally {
        persistence.close();
      }
    });

    it('still refuses a stored row this build does not know, and a damaged event of its own', () => {
      for (const stored of [
        // A type no build of this app has written.
        { type: 'not_a.turn_event' },
        // A type this build writes, damaged.
        { type: 'stage.changed', stage: 'no_such_stage' },
      ]) {
        const { persistence, path } = createPersistence();
        try {
          const task = persistence.createTask();
          const turn = startExecutingTurn(persistence, task.id);
          insertStoredTurnEvent(path, task.id, turn.turnId, (seq) => ({
            ...stored,
            taskId: task.id,
            turnId: turn.turnId,
            seq,
          }));
          expect(() => persistence.listEventsAfter(task.id, 0)).toThrow();
        } finally {
          persistence.close();
        }
      }
    });
  });

if (runsWithElectronAbi)
  describe('SqlitePersistenceClient v27', () => {
    it('deduplicates operations and rejects operation id hash conflicts', () => {
      const { persistence } = createPersistence();
      let calls = 0;
      const first = persistence.executeOperation(
        'renderer:1',
        '',
        'tasks.create',
        'op-1',
        'hash-a',
        () => {
          calls += 1;
          return persistence.createTask('deduplicated');
        },
      );
      const replayed = persistence.executeOperation(
        'renderer:1',
        '',
        'tasks.create',
        'op-1',
        'hash-a',
        () => {
          calls += 1;
          return persistence.createTask('should not run');
        },
      );

      expect(replayed).toEqual(first);
      expect(calls).toBe(1);
      expect(persistence.listTasks()).toHaveLength(1);
      expect(() =>
        persistence.executeOperation(
          'renderer:1',
          '',
          'tasks.create',
          'op-1',
          'hash-b',
          () => null,
        ),
      ).toThrow(OperationConflictError);
      persistence.close();
    });

    it('distinguishes Runtime startup from the first understanding stage at the snapshot cut', () => {
      const { persistence } = createPersistence();
      try {
        const taskId = persistence.createTask().id;
        const { turnId } = persistence.startTurn(taskId, 'first');
        const queued = persistence.queueInput(taskId, 'second', 'queue-op');
        expect(persistence.snapshot(taskId)).toMatchObject({
          lastSeq: queued.event.seq,
          activeTurn: { turnId, stage: 'understanding', runtimeStarting: true },
        });
        const stage = persistence.changeStage(taskId, turnId, 'understanding');
        expect(persistence.snapshot(taskId)).toMatchObject({
          lastSeq: stage.seq,
          activeTurn: { turnId, stage: 'understanding', runtimeStarting: false },
        });
      } finally {
        persistence.close();
      }
    });

    it('uses one monotonic sequence for all task events and replays strictly after afterSeq', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const first = persistence.startTurn(task.id, 'first');
      const queued = persistence.queueInput(task.id, 'second', 'queue-op');
      const stage = persistence.changeStage(task.id, first.turnId, 'understanding');
      const canceled = persistence.cancelTurn(task.id, first.turnId);
      const all = persistence.listEventsAfter(task.id, 0);

      expect([first.event.seq, queued.event.seq, stage.seq, canceled?.seq]).toEqual([1, 3, 4, 5]);
      expect(all.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(persistence.listEventsAfter(task.id, 2).map((event) => event.seq)).toEqual([3, 4, 5]);
      persistence.close();
    });

    it('keeps Main diagnostics scoped to the failed Turn after restart', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const first = persistence.startTurn(task.id, 'first');
      persistence.completeTurnAndFinishGoal(
        task.id,
        first.turnId,
        'failed',
        undefined,
        'team_workers_missing',
      );
      const second = persistence.startTurn(task.id, 'second');
      persistence.completeTurnAndFinishGoal(
        task.id,
        second.turnId,
        'failed',
        undefined,
        'cli_failed',
      );
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.getMainTurnFailure(task.id, first.turnId)).toBe('team_workers_missing');
        expect(reopened.getMainTurnFailure(task.id, second.turnId)).toBe('cli_failed');
        expect(reopened.getMainTurnFailure('wrong', first.turnId)).toBeNull();
        expect(reopened.snapshot(task.id).turnFailures).toContainEqual({
          turnId: first.turnId,
          reason: 'team_workers_missing',
        });
      } finally {
        reopened.close();
      }
    });

    it('reopens failure history from bounded Turn metadata without creating assistant content', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const failed = persistence.startTurn(task.id, 'request with a known failure');
      const { event } = persistence.completeTurnAndFinishGoal(
        task.id,
        failed.turnId,
        'failed',
        undefined,
        'api_credentials',
      );
      const old = persistence.startTurn(task.id, 'request with an unknown failure');
      persistence.completeTurnAndFinishGoal(task.id, old.turnId, 'failed');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(event).toMatchObject({ state: 'failed', failureReason: 'api_credentials' });
        expect(event).not.toHaveProperty('message');
        expect(reopened.snapshot(task.id).turnFailures).toEqual([
          { turnId: failed.turnId, reason: 'api_credentials' },
        ]);
        expect(reopened.listMessages(task.id).every(({ author }) => author === 'user')).toBe(true);
      } finally {
        reopened.close();
      }
    });

    function comparisonFixture() {
      const { persistence, path } = createPersistence();
      const modelId = 'alpha';
      const taskId = persistence.createTask('Projection fixture').id;
      const now = new Date().toISOString();
      const connection = persistence.createProviderConnection({
        id: 'localai:projection',
        providerId: 'localai',
        runtimeKind: 'openai_compatible',
        displayName: 'Projection',
        enabled: true,
        secretReference: null,
        verification: { status: 'unverified', verifiedAt: null, expiresAt: null, message: null },
        rateLimit: {
          mode: 'auto',
          maxConcurrentRequests: 2,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: now,
        updatedAt: now,
      });
      persistence.setTaskModelSelection(taskId, {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: modelId,
      });

      const db = new Database(path);
      db.pragma('foreign_keys = ON');
      const rows = () => db.prepare('SELECT * FROM turn_model_comparisons').all();
      const begin = () => {
        const { turnId } = startExecutingTurn(persistence, taskId);
        const messageId = randomUUID();
        persistence.changeStage(taskId, turnId, 'synthesizing');
        persistence.appendDelta(taskId, turnId, messageId, 'answer');
        return {
          messageId,
          comparison: {
            taskId,
            turnId,
            providerId: connection.providerId,
            connectionId: connection.id,
            selected: modelId,
            reported: 'beta',
          },
        };
      };
      return { persistence, path, db, rows, begin, taskId, connection };
    }

    it.each(['insert', 'ignored', 'owner', 'blocked', 'cancel', 'refused', 'success'] as const)(
      'recovers a comparison at the router boundary (%s)',
      async (mode) => {
        const { IpcRouter, TaskMailbox } = await import('./ipc');
        const { persistence, db, rows, begin, taskId } = comparisonFixture();
        try {
          const { comparison } = begin();
          const { turnId } = comparison;
          const runtimes = new Map([[turnId, 'provider']]);
          const mailbox = new TaskMailbox();
          const publish = vi.fn(),
            unrelated = vi.fn(),
            advance = vi.fn(),
            send = vi.fn(),
            measured = vi.fn(),
            finish = vi.fn();
          const router = Object.assign(Object.create(IpcRouter.prototype), {
            persistence,
            mailbox,
            turnRuntimes: runtimes,
            managedCodingHarness: { finishTurn: finish, hasActiveCommandSessions: () => false },
            providerRegistry: { resolve: send },
            dispatchQueueTransition: advance,
            recordTurnDiagnosticEvent: vi.fn(),
            pushTaskUpdated: vi.fn(),
            ports: [
              { taskId, port: { postMessage: publish } },
              { taskId: 'other', port: { postMessage: unrelated } },
            ],
            teamMcpBridge: { unregister: vi.fn() },
            turnStreamingResources: { release: vi.fn() },
            teamRequiredTurns: new Set(),
            teamSkillExpectedTurns: new Set(),
            teamSkillResolutionByTurn: new Map(),
            unverifiedGithubCloses:
              mode === 'refused'
                ? new Map([[turnId, new Map([['fixture', 'denied']])]])
                : new Map(),
            resolvedModelByTurn: new Map([[turnId, 'stale-fixture']]),
            resolvedProviderByTurn: new Map(),
            pendingTaskTitles: new Map(),
            pendingProjectMemoriesByTurn: new Map(),
            runtimeDiagnosticContextByTurn: new Map(),
            turnWorkspaceByTurn: new Map(),
            baselinesByTurn: new Map(),
            fileEditByKey: new Map(),
            quarantinedRuntimeTasks: new Set(),
            providerExecutionIdByTurn: new Map([[turnId, 'exec']]),
            managedWorkerTurn: new Map(),
            attachmentCapabilityByTurn: new Map(),
            attachmentCustodyByTurn: new Map(),
            notifyTurnEnded: vi.fn(),
            ingestGeneratedImages: vi.fn(),
            commitProjectMemoryCandidates: vi.fn(),
          });
          const complete = () =>
            Reflect.get(IpcRouter.prototype, 'completeProviderTeamTurn').call(
              router,
              taskId,
              turnId,
              'answer',
              'message',
              true,
              undefined,
              measured,
              () =>
                !router.providerExecutionIdByTurn.has(turnId)
                  ? null
                  : mode === 'owner'
                    ? { ...comparison, connectionId: 'wrong' }
                    : comparison,
            );
          if (mode === 'cancel') {
            await mailbox.run(taskId, () => {
              persistence.cancelTurn(taskId, turnId);
              runtimes.delete(turnId);
            });
            await complete();
            expect(publish).not.toHaveBeenCalled();
            expect(rows()).toEqual([]);
            expect(persistence.getActiveTurnId(taskId)).toBeNull();
            return;
          }
          persistence.queueInput(taskId, 'next', 'next-operation');
          if (mode === 'ignored')
            db.exec(
              'CREATE TRIGGER ignore_pair BEFORE INSERT ON turn_model_comparisons BEGIN SELECT RAISE(IGNORE); END',
            );
          if (mode === 'insert' || mode === 'blocked')
            db.exec(
              "CREATE TRIGGER block_pair BEFORE INSERT ON turn_model_comparisons BEGIN SELECT RAISE(ABORT,'fixture'); END",
            );
          if (mode === 'blocked')
            db.exec(
              "CREATE TRIGGER block_failed BEFORE UPDATE OF state ON turns WHEN NEW.state='failed' BEGIN SELECT RAISE(ABORT,'blocked'); END",
            );
          await Promise.all([complete(), complete()]);
          expect(unrelated).not.toHaveBeenCalled();
          expect(send).not.toHaveBeenCalled();
          expect(rows()).toHaveLength(mode === 'success' ? 1 : 0);
          expect(measured).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
          expect(finish).toHaveBeenCalledTimes(1);
          if (mode === 'blocked') {
            expect(publish).not.toHaveBeenCalled();
            expect(advance).not.toHaveBeenCalled();
            expect(persistence.getActiveTurnId(taskId)).toBe(turnId);
            expect(runtimes.get(turnId)).toBe('provider');
            db.exec('DROP TRIGGER block_failed');
            expect(persistence.interruptActiveTurns()).toBe(1);
            return;
          }
          expect(runtimes.has(turnId)).toBe(false);
          expect(publish).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              type: 'turn.completed',
              turnId,
              state: mode === 'success' ? 'completed' : 'failed',
            }),
          );
          const [wire] = publish.mock.calls[0] ?? [];
          expect(turnEventSchema.safeParse(wire).success).toBe(true);
          expect(wire).not.toHaveProperty('modelComparison');
          expect(wire.resolvedModel).toBe(mode === 'success' ? 'beta' : undefined);
          expect(persistence.getTurnModelIdentity(taskId, turnId).resolution.resolvedModel).toBe(
            mode === 'success' ? 'beta' : null,
          );
          if (mode !== 'success') expect(JSON.stringify(publish.mock.calls)).not.toContain('beta');
          expect(advance).toHaveBeenCalledTimes(1);
          const next = persistence.getActiveTurnId(taskId);
          expect(next).not.toBeNull();
          expect(next).not.toBe(turnId);
          expect(advance).toHaveBeenCalledWith(
            expect.objectContaining({
              started: expect.objectContaining({ turnId: next, text: 'next' }),
            }),
          );
        } finally {
          db.close();
          persistence.close();
        }
      },
    );

    it('commits a private model comparison only with its final answer and rolls back on error', () => {
      const { persistence, path, db, rows, begin, taskId, connection } = comparisonFixture();
      try {
        for (const state of ['failed', 'interrupted', 'canceled'] as const) {
          const { comparison } = begin();
          if (state === 'canceled') persistence.cancelTurn(taskId, comparison.turnId);
          else
            persistence.completeTurnAndFinishGoal(
              taskId,
              comparison.turnId,
              state,
              undefined,
              undefined,
              comparison,
            );
          expect(rows()).toEqual([]);
        }
        const { messageId, comparison } = begin();
        const { turnId } = comparison;
        const complete = (value: typeof comparison) =>
          persistence.completeTurnAndFinishGoal(
            taskId,
            turnId,
            'completed',
            undefined,
            undefined,
            value,
          );
        expect(() => complete({ ...comparison, taskId: 'other' })).toThrow();
        expect(rows()).toEqual([]);
        db.exec(
          "CREATE TRIGGER reject_pair BEFORE INSERT ON turn_model_comparisons BEGIN SELECT RAISE(ABORT,'fixture'); END",
        );
        expect(() => complete(comparison)).toThrow('Turn model comparison could not be saved');
        expect(persistence.getActiveTurnId(taskId)).toBe(turnId);
        expect(rows()).toEqual([]);
        db.exec('DROP TRIGGER reject_pair');
        const committed = complete(comparison).event;
        expect(comparedTurnCompletionSchema.safeParse(committed).success).toBe(true);
        expect(committed).toMatchObject({
          modelComparison: { taskId, turnId, messageId, selected: 'alpha', reported: 'beta' },
          resolvedModel: 'beta',
          message: { id: messageId, content: 'answer' },
        });
        expect(rows()).toEqual([
          {
            task_id: taskId,
            turn_id: turnId,
            message_id: messageId,
            selected_model: 'alpha',
            reported_model: 'beta',
          },
        ]);
        expect(() => complete(comparison)).toThrow();
        const next = begin().comparison;
        expect(
          persistence.completeTurnAndFinishGoal(
            taskId,
            next.turnId,
            'completed',
            undefined,
            undefined,
            { ...next, reported: 'sk-fixture' },
          ).event,
        ).toMatchObject({
          resolvedModel: 'alpha',
          modelComparison: { taskId, turnId: next.turnId, selected: 'alpha', reported: null },
        });
        expect(rows()).toContainEqual(
          expect.objectContaining({ turn_id: next.turnId, reported_model: null }),
        );
        persistence.setTaskModelSelection(taskId, {
          connectionId: connection.id,
          requestedProvider: connection.providerId,
          requestedModel: 'sk-fixture',
        });
        const hidden = begin().comparison;
        const withheld = persistence.completeTurnAndFinishGoal(
          taskId,
          hidden.turnId,
          'completed',
          undefined,
          undefined,
          { ...hidden, selected: 'sk-fixture', reported: 'sk-fixture' },
        ).event;
        expect(withheld).not.toHaveProperty('resolvedModel');
        expect(withheld).toMatchObject({
          modelComparison: { taskId, turnId: hidden.turnId, selected: null, reported: null },
        });
        expect(rows()).toContainEqual(
          expect.objectContaining({
            turn_id: hidden.turnId,
            selected_model: null,
            reported_model: null,
          }),
        );
        expect(
          JSON.stringify(db.prepare('SELECT resolution_json,resolved_model FROM turns').all()),
        ).not.toContain('sk-fixture');
        const oldEvents = JSON.stringify(db.prepare('SELECT payload_json FROM turn_events').all());
        expect(oldEvents).not.toMatch(
          /modelComparison|reported_model|reportedModel|resolvedModel|sk-fixture/,
        );
        expect(
          persistence
            .listEventsAfter(taskId, 0)
            .filter((e) => e.type === 'turn.completed' && e.turnId === turnId),
        ).toHaveLength(1);
        persistence.close();
        const reopened = new SqlitePersistenceClient(path);
        try {
          expect(reopened.getTurnModelIdentity(taskId, turnId).resolution.resolvedModel).toBe(
            'beta',
          );
          expect(rows()).toHaveLength(3);
          db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
          expect(rows()).toEqual([]);
        } finally {
          reopened.close();
        }
      } finally {
        db.close();
        persistence.close();
      }
    });

    function finishComparison(
      { persistence, taskId, begin }: ReturnType<typeof comparisonFixture>,
      reported?: string | null,
      selected = 'alpha',
    ) {
      const { comparison } = begin();
      const { event } = persistence.completeTurnAndFinishGoal(
        taskId,
        comparison.turnId,
        'completed',
        undefined,
        undefined,
        reported === undefined ? undefined : { ...comparison, selected, reported },
      );
      if (event.type !== 'turn.completed') throw new Error('Expected a completion');
      return event;
    }

    it('projects only committed comparisons through the requested sequence without changing replay', () => {
      const fixture = comparisonFixture();
      const { persistence, taskId, db, begin, path, connection } = fixture;
      try {
        const first = finishComparison(fixture, 'beta');
        const old = finishComparison(fixture);
        persistence.recordTurnResolution(taskId, old.turnId, {
          resolvedProvider: 'localai',
          resolvedModel: 'beta',
        });
        const missing = finishComparison(fixture, null);
        const hidden = finishComparison(fixture, 'sk-fixture');
        const last = finishComparison(fixture, 'alpha');
        const { comparison } = begin();
        persistence.cancelTurn(taskId, comparison.turnId);
        persistence.setTaskModelSelection(taskId, {
          connectionId: connection.id,
          requestedProvider: connection.providerId,
          requestedModel: 'sk-fixture',
        });
        const withheld = finishComparison(fixture, 'sk-fixture', 'sk-fixture');
        expect(withheld).toMatchObject({ modelComparison: { selected: null, reported: null } });
        const snapshot = persistence.snapshot(taskId);
        const replay = persistence.listEventsAfter(taskId, 0);
        const messages = persistence.listMessages(taskId);
        const before = db.prepare('SELECT payload_json FROM turn_events ORDER BY seq').all();
        const read = (through: number, after = 0) =>
          persistence.listComparedCompletions(taskId, through, after);
        expect(read(first.seq - 1)).toEqual([]);
        expect(read(old.seq)).toEqual([first]);
        expect(read(last.seq, first.seq)).toEqual([missing, hidden, last]);
        expect(read(snapshot.lastSeq)).toEqual([first, missing, hidden, last, withheld]);
        expect(persistence.listModelComparisons(taskId)).toEqual(
          [first, missing, hidden, last, withheld].map((event) => {
            if (!('modelComparison' in event)) throw new Error('Expected committed comparison');
            return event.modelComparison;
          }),
        );
        expect(read(last.seq, last.seq)).toEqual([]);
        expect(read(last.seq, snapshot.lastSeq)).toEqual([]);
        expect(read(last.seq - 0.5)).toEqual([]);
        expect(read(Number.NaN)).toEqual([]);
        expect(read(last.seq, -1)).toEqual([]);
        expect(persistence.listEventsAfter(taskId, 0)).toEqual(replay);
        expect(persistence.snapshot(taskId)).toEqual(snapshot);
        expect(persistence.listMessages(taskId)).toEqual(messages);
        expect(db.prepare('SELECT payload_json FROM turn_events ORDER BY seq').all()).toEqual(
          before,
        );
        expect(JSON.stringify(replay)).not.toMatch(/modelComparison|sk-fixture/);
        persistence.close();
        const reopened = new SqlitePersistenceClient(path);
        try {
          expect(reopened.listComparedCompletions(taskId, snapshot.lastSeq)).toEqual([
            first,
            missing,
            hidden,
            last,
            withheld,
          ]);
          db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
          expect(db.prepare('SELECT * FROM turn_model_comparisons').all()).toEqual([]);
        } finally {
          reopened.close();
        }
      } finally {
        db.close();
        persistence.close();
      }
    });

    it('rejects inconsistent comparison owners, terminal rows and duplicate completions independently', () => {
      const fixture = comparisonFixture();
      const { persistence, taskId, db } = fixture;
      try {
        const other = persistence.createTask('Other').id;
        const first = finishComparison(fixture, 'beta');
        const second = finishComparison(fixture, 'beta');
        const read = () => persistence.listComparedCompletions(taskId, second.seq);
        expect(persistence.listComparedCompletions(other, second.seq)).toEqual([]);
        const raw = db
          .prepare('SELECT payload_json FROM turn_events WHERE task_id=? AND seq=?')
          .get(taskId, first.seq) as { payload_json: string };
        const event = turnEventSchema.parse(JSON.parse(raw.payload_json));
        if (event.type !== 'turn.completed' || !event.message) throw new Error('fixture');
        // Commit each change before reading from the client's separate connection.
        const check = (
          sql: string,
          bad: unknown,
          original: unknown,
          ...keys: (string | number)[]
        ) => {
          const update = db.prepare(sql);
          expect(update.run(bad, ...keys).changes).toBe(1);
          expect(read()).toEqual([second]);
          expect(update.run(original, ...keys).changes).toBe(1);
          expect(read()).toEqual([first, second]);
        };
        check(
          'UPDATE turn_model_comparisons SET task_id=? WHERE turn_id=?',
          other,
          taskId,
          first.turnId,
        );
        const otherMessage = comparedTurnCompletionSchema.parse(second).message.id;
        check(
          'UPDATE turn_model_comparisons SET message_id=? WHERE turn_id=?',
          otherMessage,
          event.message.id,
          first.turnId,
        );
        check(
          'UPDATE turns SET assistant_message_id=? WHERE id=?',
          otherMessage,
          event.message.id,
          first.turnId,
        );
        check('UPDATE turns SET state=? WHERE id=?', 'failed', 'completed', first.turnId);
        check(
          'UPDATE messages SET content=? WHERE id=?',
          'changed',
          event.message.content,
          event.message.id,
        );
        check(
          'UPDATE messages SET turn_id=? WHERE id=?',
          second.turnId,
          first.turnId,
          event.message.id,
        );
        check(
          'UPDATE turn_model_comparisons SET selected_model=? WHERE turn_id=?',
          'other',
          'alpha',
          first.turnId,
        );
        check(
          'UPDATE turn_model_comparisons SET reported_model=? WHERE turn_id=?',
          'sk-fixture',
          'beta',
          first.turnId,
        );
        check(
          'UPDATE turn_model_comparisons SET reported_model=? WHERE turn_id=?',
          'other',
          'beta',
          first.turnId,
        );
        check(
          'UPDATE turn_events SET schema_version=? WHERE task_id=? AND seq=?',
          2,
          1,
          taskId,
          first.seq,
        );
        for (const payload of [
          '{',
          JSON.stringify({ ...event, resolvedModel: 'other' }),
          JSON.stringify({ ...event, taskId: other }),
          JSON.stringify({ ...event, turnId: second.turnId }),
          JSON.stringify({ ...event, seq: second.seq }),
          JSON.stringify({ ...event, state: 'failed' }),
          JSON.stringify({ ...event, message: { ...event.message, author: 'user' } }),
          JSON.stringify({ ...event, message: { ...event.message, id: randomUUID() } }),
          JSON.stringify({ ...event, message: { ...event.message, content: ' ' } }),
        ])
          check(
            'UPDATE turn_events SET payload_json=? WHERE task_id=? AND seq=?',
            payload,
            raw.payload_json,
            taskId,
            first.seq,
          );
        expect(read()).toEqual([first, second]);
        db.prepare(
          `INSERT INTO turn_events(id,task_id,turn_id,seq,type,payload_json,created_at)
          SELECT ?,task_id,turn_id,?,type,?,created_at FROM turn_events WHERE task_id=? AND seq=?`,
        ).run(
          randomUUID(),
          second.seq + 1,
          JSON.stringify({ ...event, seq: second.seq + 1 }),
          taskId,
          first.seq,
        );
        expect(persistence.listComparedCompletions(taskId, second.seq + 1)).toEqual([second]);
        expect(persistence.listComparedCompletions(taskId, second.seq + 1, second.seq)).toEqual([]);
      } finally {
        db.close();
        persistence.close();
      }
    });

    it('stores Codex work updates separately from the final user-facing conclusion', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, '作業して');
      const messageId = randomUUID();
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      persistence.appendDelta(
        task.id,
        turn.turnId,
        messageId,
        '調査を開始します。\n\n原因を確認しました。\n\n修正完了です。',
      );

      const event = persistence.completeTurn(task.id, turn.turnId, 'completed', '修正完了です。');

      expect(event).toMatchObject({
        type: 'turn.completed',
        message: {
          content: '修正完了です。',
          workContent: '調査を開始します。\n\n原因を確認しました。',
        },
      });
      expect(persistence.listMessages(task.id).at(-1)).toMatchObject({
        content: '修正完了です。',
        workContent: '調査を開始します。\n\n原因を確認しました。',
      });
      persistence.close();
    });

    it('reports the assistant message a Turn streams into, and nothing before its first delta', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, '図を作って');
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      expect(persistence.assistantMessageIdFor(task.id, turn.turnId)).toBeNull();

      const messageId = randomUUID();
      persistence.appendDelta(task.id, turn.turnId, messageId, '図を描きます。');

      expect(persistence.assistantMessageIdFor(task.id, turn.turnId)).toBe(messageId);
      expect(persistence.assistantMessageIdFor('other-task', turn.turnId)).toBeNull();
      persistence.close();
    });

    it('keeps a Provider preamble approval-eligible until final synthesis', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'update a file');
      const messageId = randomUUID();
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);

      expect(() =>
        persistence.appendDelta(task.id, turn.turnId, messageId, '内容を確認します。'),
      ).not.toThrow();
      const requested = persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, { callId: 'provider-tool-after-preamble' }),
      );
      expect(requested.approval.state).toBe('pending');
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');

      // A CLI can keep explaining its command while the host waits for the user's decision.
      persistence.appendDelta(task.id, turn.turnId, messageId, '承認を待ちます。');
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
      expect(persistence.getApproval(task.id, requested.approval.id).state).toBe('pending');
      expect(persistence.listMessages(task.id).at(-1)?.content).toBe(
        '内容を確認します。承認を待ちます。',
      );

      persistence.close();
    });

    it('atomically rejects a delta that would exceed the persisted turn byte quota', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'stream safely');
      const messageId = randomUUID();
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      persistence.appendDelta(task.id, turn.turnId, messageId, 'a');
      const rawDb = Reflect.get(persistence, 'db') as Database.Database;
      rawDb
        .prepare('UPDATE messages SET content = ? WHERE id = ?')
        .run('a'.repeat(PROVIDER_STREAM_LIMITS.persistedTurnBytes), messageId);

      expect(() => persistence.appendDelta(task.id, turn.turnId, messageId, 'b')).toThrowError(
        ProviderQuotaExceededError,
      );
      expect(
        (
          rawDb
            .prepare('SELECT length(CAST(content AS BLOB)) AS bytes FROM messages WHERE id = ?')
            .get(messageId) as { bytes: number }
        ).bytes,
      ).toBe(PROVIDER_STREAM_LIMITS.persistedTurnBytes);
      persistence.close();
    });

    it('stops streaming at the chat message limit and still reads back an oversized message', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'very long answer');
      const messageId = randomUUID();
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      persistence.appendDelta(task.id, turn.turnId, messageId, 'a');
      const rawDb = Reflect.get(persistence, 'db') as Database.Database;
      rawDb
        .prepare('UPDATE messages SET content = ? WHERE id = ?')
        .run('a'.repeat(1_000_000), messageId);
      expect(() => persistence.appendDelta(task.id, turn.turnId, messageId, 'b')).toThrowError(
        ProviderQuotaExceededError,
      );

      // The limit counts UTF-16 units: an emoji is 2, though SQLite length() counts it as 1.
      const setContent = rawDb.prepare('UPDATE messages SET content = ? WHERE id = ?');
      setContent.run('😀'.repeat(499_999), messageId);
      persistence.appendDelta(task.id, turn.turnId, messageId, '😀');
      expect(() => persistence.appendDelta(task.id, turn.turnId, messageId, 'b')).toThrowError(
        ProviderQuotaExceededError,
      );
      expect(persistence.listMessages(task.id).at(-1)?.content).toBe('😀'.repeat(500_000));
      // Three bytes per character must not trip the limit early.
      setContent.run('あ'.repeat(999_999), messageId);
      persistence.appendDelta(task.id, turn.turnId, messageId, 'い');
      expect(() => persistence.appendDelta(task.id, turn.turnId, messageId, 'う')).toThrowError(
        ProviderQuotaExceededError,
      );

      // A message stored past the contract limit (older builds) must not break reads or completion.
      rawDb
        .prepare('UPDATE messages SET content = ? WHERE id = ?')
        .run('a'.repeat(1_000_001), messageId);
      expect(() => persistence.listMessages(task.id)).not.toThrow();
      expect(() => persistence.interruptActiveTurns()).not.toThrow();
      expect(persistence.listMessages(task.id).at(-1)?.content).toHaveLength(1_000_000);
      persistence.close();
    });

    it('rejects a second active turn and dequeues queued input in ordinal order', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const active = persistence.startTurn(task.id, 'active');
      expect(() => persistence.startTurn(task.id, 'parallel')).toThrow(TurnActiveError);
      expect(persistence.queueInput(task.id, 'queued one', 'q1').ordinal).toBe(1);
      expect(persistence.queueInput(task.id, 'queued two', 'q2').ordinal).toBe(2);

      persistence.cancelTurn(task.id, active.turnId);
      const transition = persistence.startNextQueued(task.id);
      expect(transition?.started.text).toBe('queued one');
      expect(transition?.queueEvent).toMatchObject({
        type: 'queue.changed',
        queued: [{ ordinal: 2, text: 'queued two' }],
      });
      expect(persistence.snapshot(task.id).queued).toEqual([{ ordinal: 2, text: 'queued two' }]);
      persistence.close();
    });

    it('rejects queued input that cannot be read back', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      expect(() => persistence.queueInput(task.id, '   ', 'blank')).toThrow(
        'Queued input text is invalid',
      );
      expect(() => persistence.queueInput(task.id, 'x'.repeat(100_001), 'too-long')).toThrow(
        'Queued input text is invalid',
      );
      persistence.close();
    });

    it('persists valid steering as a user message and rejects stale expectedTurnId', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const active = persistence.startTurn(task.id, 'original');

      expect(() => persistence.steerTurn(task.id, 'stale', 'wrong-turn')).toThrow(SteerStaleError);
      persistence.steerTurn(task.id, '追加条件', active.turnId);
      expect(
        persistence.listMessages(task.id).map((message) => [message.author, message.content]),
      ).toEqual([
        ['user', 'original'],
        ['user', '追加条件'],
      ]);
      persistence.close();
    });

    it('keeps queued input across restart and exposes task attributes and snapshots', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('attributes');
      persistence.setPinned(task.id, true);
      persistence.setGoal(task.id, 'goal');
      persistence.setDraft(task.id, 'draft');
      persistence.setWorkspace(task.id, '/tmp/workspace');
      persistence.queueInput(task.id, 'resume me', 'q1');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listTasks()[0]).toMatchObject({
        pinned: true,
        goal: 'goal',
        goalState: { objective: 'goal', status: 'paused' },
        workspacePath: '/tmp/workspace',
      });
      expect(reopened.getDraft(task.id)).toBe('draft');
      expect(reopened.snapshot(task.id)).toMatchObject({
        activeTurn: null,
        queued: [{ ordinal: 1, text: 'resume me' }],
      });
      expect(reopened.startNextQueued(task.id)?.started.text).toBe('resume me');
      reopened.close();
    });

    it.each([
      ['    担当を雇ってください。\n\nこの例文を添削してください。\n', false],
      ['> 担当を雇ってください。\n\nこの例文を添削してください。\n', false],
      ['担当を雇ってください。', true],
      ['チームで進めてください。\n', true],
    ] as const)(
      'preserves Goal Markdown across start, storage and resumed Turn acceptance',
      (objective, hiring) => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask('Goal input boundary');
        try {
          const input = goalStartInputSchema.parse({ taskId: task.id, objective });
          const first = persistence.startGoalTurn(task.id, input.objective);
          expect(first.task.goal).toBe(objective);
          expect(first.started.text).toBe(objective);
          expect(first.started.teamTurn).toBe(hiring);
          expect(requiresTeamWorkersInput(first.started.text)).toBe(hiring);
          persistence.pauseGoalAndCancelTurn(task.id, first.started.turnId);
        } finally {
          persistence.close();
        }
        const reopened = new SqlitePersistenceClient(path);
        try {
          expect(reopened.getTask(task.id).goal).toBe(objective);
          const resumed = reopened.resumeGoalTurn(task.id);
          expect(resumed.started.text).toBe(`Goalを続けてください:\n\n${objective}`);
          expect(reopened.listMessages(task.id).at(-1)?.content).toBe(resumed.started.text);
          expect(resumed.started.teamTurn).toBe(hiring);
          expect(requiresTeamWorkersInput(resumed.started.text)).toBe(hiring);
          expect(
            reopened
              .prepareContext(task.id, resumed.started.turnId)
              .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
          ).toHaveLength(hiring ? 1 : 0);
        } finally {
          reopened.close();
        }
      },
    );

    it('retains the Skill creator selection and preserves explicit removal across reopens', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Skill creation');
      const unrelated = persistence.createTask('Independent Skill selection');
      const creator = {
        kind: 'chat' as const,
        ref: { source: 'builtin' as const, skillId: 'skill-creator', digest: 'a'.repeat(64) },
      };
      const other = {
        kind: 'chat' as const,
        ref: { source: 'created' as const, skillId: 'review', digest: 'b'.repeat(64) },
      };
      try {
        persistence.setDraftSkillSelections(task.id, [creator, other]);
        persistence.setDraftSkillSelections(unrelated.id, [creator]);
        expect(persistence.getDraftSkillSelections(task.id)).toEqual([creator, other]);
      } finally {
        persistence.close();
      }

      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.getDraftSkillSelections(task.id)).toEqual([creator, other]);
        reopened.setDraftSkillSelections(task.id, [other]);
        expect(reopened.getDraftSkillSelections(task.id)).toEqual([other]);
      } finally {
        reopened.close();
      }

      const afterRemoval = new SqlitePersistenceClient(path);
      try {
        expect(afterRemoval.getDraftSkillSelections(task.id)).toEqual([other]);
        expect(afterRemoval.getDraftSkillSelections(unrelated.id)).toEqual([creator]);
      } finally {
        afterRemoval.close();
      }
    });

    it('does not execute a restored Task Skill when disabled or replaced by another digest', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Review Skills');
      const skillId = 'review-local';
      const skills = new SkillSettingsService({ homePath: dirname(path) });
      const install = async (body: string) => {
        return skills.installSkill({
          kind: 'chat',
          skillId,
          files: [
            {
              path: 'SKILL.md',
              content: `---\nname: Review\ndescription: Review files\n---\n\n${body}`,
            },
          ],
        });
      };
      let selection: ReturnType<SqlitePersistenceClient['getDraftSkillSelections']>[number];
      try {
        const installed = await install('Review the selected files.');
        selection = { kind: 'chat', ref: installed.ref };
        persistence.setDraftSkillSelections(task.id, [selection]);
      } finally {
        persistence.close();
      }

      const reopened = new SqlitePersistenceClient(path);
      try {
        const restored = reopened.getDraftSkillSelections(task.id);
        expect(restored).toEqual([selection]);
        await expect(skills.resolveSelections(restored)).resolves.toMatchObject([{ selection }]);

        await skills.setCreatedEnabled(skillId, selection.ref.digest, false);
        await expect(skills.resolveSelections(restored)).rejects.toMatchObject({
          code: 'INVALID_SKILL',
        });
        await skills.setCreatedEnabled(skillId, selection.ref.digest, true);
        await skills.removeCreated(skillId, selection.ref.digest);
        const replacement = await install('Review only the selected TypeScript files.');
        expect(replacement.ref.digest).not.toBe(selection.ref.digest);
        await expect(skills.resolveSelections(restored)).rejects.toMatchObject({
          code: 'SOURCE_CHANGED',
        });
        expect(reopened.getDraftSkillSelections(task.id)).toEqual([selection]);
      } finally {
        reopened.close();
      }
    });

    it('persists the tools-disabled retry notice only for the affected Task', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('Retry notice');
      const other = persistence.createTask('Another task');
      try {
        const started = persistence.startTurn(task.id, 'Test retry');
        const notice = persistence.recordTurnToolsDisabled(task.id, started.turnId);
        expect(persistence.listEventsAfter(task.id, notice.seq - 1)).toContainEqual(notice);
        expect(persistence.snapshot(task.id).toolsDisabledTurnIds).toEqual([started.turnId]);
        expect(persistence.snapshot(other.id).toolsDisabledTurnIds).toBeUndefined();
      } finally {
        persistence.close();
      }
    });

    it('enforces the untrimmed Goal length bound and rejects blank-only objectives', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('Goal length boundary');
      try {
        expect(() => persistence.startGoal(task.id, ' \t\r\n　')).toThrow();
        expect(() => persistence.startGoal(task.id, ` ${'x'.repeat(4000)}`)).toThrow();
        const objective = ` ${'x'.repeat(3999)}`;
        expect(persistence.startGoal(task.id, objective).goal).toBe(objective);
      } finally {
        persistence.close();
      }
    });

    it('preserves Goal usage and epoch only for the identical raw objective', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('Goal raw identity');
      const objective = '    担当を雇ってください。\n\nこの例文を添削してください。\n';
      try {
        const first = persistence.startGoalTurn(task.id, objective);
        persistence.recordTurnProviderUsage(task.id, first.started.turnId, {
          inputTokens: 12,
          outputTokens: 8,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
          providerCost: null,
          source: 'provider_api',
        });
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, first.started.turnId, stage);
        persistence.completeTurnAndFinishGoal(task.id, first.started.turnId, 'completed');
        const epochs = persistence.getBackgroundEpochs(task.id);
        expect(persistence.startGoal(task.id, objective).goalState).toMatchObject({
          objective,
          tokensUsed: 20,
        });
        expect(persistence.getBackgroundEpochs(task.id)).toEqual(epochs);
        expect(persistence.startGoal(task.id, objective.trim()).goalState).toMatchObject({
          objective: objective.trim(),
          tokensUsed: 0,
        });
        expect(persistence.getBackgroundEpochs(task.id).contextEpoch).toBe(epochs.contextEpoch + 1);
      } finally {
        persistence.close();
      }
    });

    it('finds what the user said behind any number of Turns the app began', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('Long work');
        persistence.cancelTurn(task.id, persistence.startTurn(task.id, 'push して').turnId);
        let last = '';
        for (let i = 0; i < 150; i++) {
          last = persistence.startTurn(task.id, GOAL_AUTO_CONTINUE_REQUEST).turnId;
          persistence.cancelTurn(task.id, last);
        }
        expect(persistence.listUserAuthoredMessages(task.id, last).map(({ text }) => text)).toEqual(
          ['push して'],
        );
      } finally {
        persistence.close();
      }
    });

    it('takes the Goal the app writes out again for no more than a word to go on', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('Goal');
        persistence.cancelTurn(task.id, persistence.startTurn(task.id, 'push はしないで').turnId);
        const turn = persistence.startTurn(task.id, goalResumeText('直して push して'));
        expect(
          persistence.listUserAuthoredMessages(task.id, turn.turnId).map(({ text }) => text),
        ).toEqual(['push はしないで', '続けて']);
      } finally {
        persistence.close();
      }
    });

    it('keeps the note of a repository until it is taken away', () => {
      const { persistence, path } = createPersistence();
      persistence.writeGitNote('a', 'one');
      persistence.writeGitNote('a', 'two');
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.readGitNote('a')).toBe('two');
        reopened.writeGitNote('a', null);
        expect(reopened.readGitNote('a')).toBeNull();
      } finally {
        reopened.close();
      }
    });

    it.each(['direct', 'queued'] as const)(
      'resumes missing input via a %s reply and continues the next step exactly once',
      (replyPath) => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask('Goal input');
        let turn = persistence.startGoalTurn(task.id, '検証コードを確認する').started;
        const finish = (turnId: string, body: string, report: object) => {
          for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
            persistence.changeStage(task.id, turnId, stage);
          persistence.appendDelta(
            task.id,
            turnId,
            'answer-' + turnId,
            body + '\n\n```sprint-goal\n' + JSON.stringify({ ...report, turnId }) + '\n```',
          );
          return persistence.completeTurnAndFinishGoal(task.id, turnId, 'completed');
        };
        if (replyPath === 'queued') persistence.queueInput(task.id, '314', 'early-reply');
        const waiting = finish(turn.turnId, 'コードを教えてください。', {
          status: 'waiting',
          summary: '検証コードは何ですか？',
        });
        expect(waiting.task?.goalState?.status).toBe('waiting');
        expect(waiting.event).toMatchObject({ message: { content: 'コードを教えてください。' } });
        expect(persistence.continueGoalAfterTurn(task.id, turn.turnId)).toBeNull();
        turn =
          replyPath === 'queued'
            ? persistence.startNextQueued(task.id)!.started
            : persistence.startTurn(task.id, '314');
        expect(persistence.getTask(task.id).goalState?.status).toBe('active');
        const report = { status: 'continue', summary: 'コードを受領した', next: '桁数を確認する' };
        finish(turn.turnId, '照合中です。', report);
        const next = persistence.continueGoalAfterTurn(task.id, turn.turnId);
        expect(next?.started.turnId).toBeTruthy();
        // The fixed text the views tell this Turn by: it goes on with the same work.
        expect(next?.started.text).toBe(GOAL_AUTO_CONTINUE_REQUEST);
        expect(persistence.listMessages(task.id).at(-1)?.content).toBe(GOAL_AUTO_CONTINUE_REQUEST);
        expect(persistence.continueGoalAfterTurn(task.id, turn.turnId)).toBeNull();
        // What the app wrote in the user's place is no request of the user's.
        expect(persistence.listUserAuthoredMessages(task.id, next!.started.turnId)).toEqual([
          { id: expect.any(String), turn: 'earlier', text: '検証コードを確認する' },
          { id: expect.any(String), turn: 'current', text: '314' },
        ]);
        expect(
          persistence
            .prepareContext(task.id, next!.started.turnId)
            .fragments.some((f) => f.content.includes(report.next)),
        ).toBe(true);
        finish(next!.started.turnId, '確認できました。', {
          status: 'achieved',
          summary: '314は3桁で一致',
        });
        persistence.close();
        const reopened = new SqlitePersistenceClient(path);
        try {
          expect(reopened.getTask(task.id).goalState).toMatchObject({
            status: 'completed',
            report: { summary: '314は3桁で一致' },
          });
          expect(reopened.getActiveTurnId(task.id)).toBeNull();
        } finally {
          reopened.close();
        }
      },
    );

    it.each(['model', 'workspace'] as const)(
      'does not continue a Goal on a changed %s',
      (change) => {
        const { persistence, path } = createPersistence();
        try {
          const task = persistence.createTask('scope change');
          const { started } = persistence.startGoalTurn(task.id, 'stay in scope');
          for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
            persistence.changeStage(task.id, started.turnId, stage);
          persistence.appendDelta(
            task.id,
            started.turnId,
            'reply',
            'First step.\n```sprint-goal\n' +
              JSON.stringify({
                turnId: started.turnId,
                status: 'continue',
                summary: 'first result',
                next: 'second step',
              }) +
              '\n```',
          );
          persistence.completeTurnAndFinishGoal(task.id, started.turnId, 'completed');
          if (change === 'model')
            persistence.setTaskModelSelection(task.id, {
              connectionId: 'builtin:codex-cli',
              requestedProvider: 'openai',
              requestedModel: 'different-model',
            });
          else persistence.setWorkspace(task.id, dirname(path));
          expect(persistence.continueGoalAfterTurn(task.id, started.turnId)).toBeNull();
          expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
          expect(persistence.getActiveTurnId(task.id)).toBeNull();
        } finally {
          persistence.close();
        }
      },
    );

    it('pauses a canceled Goal from either cancellation entry point and leaves normal chat alone', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('cancel goal');
        const { started } = persistence.startGoalTurn(task.id, 'deliver an answer');
        expect(persistence.cancelTurn(task.id, started.turnId)).toMatchObject({
          state: 'canceled',
        });
        expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
        const chat = persistence.startTurn(task.id, 'ordinary message');
        persistence.completeTurn(task.id, chat.turnId, 'failed');
        expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
        const resumed = persistence.resumeGoalTurn(task.id);
        persistence.completeTurn(task.id, resumed.started.turnId, 'failed');
        expect(persistence.getTask(task.id).goalState?.status).toBe('blocked');
      } finally {
        persistence.close();
      }
    });

    it('gives queued user input priority and never replays the old Goal continuation', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('queued before continuation');
        const { started } = persistence.startGoalTurn(task.id, 'two steps');
        persistence.queueInput(task.id, 'unrelated user request', 'queued-user');
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, started.turnId, stage);
        const result = {
          turnId: started.turnId,
          status: 'continue',
          summary: 'first step done',
          next: 'second step',
        };
        persistence.appendDelta(
          task.id,
          started.turnId,
          'reply',
          'Step one.\n```sprint-goal\n' + JSON.stringify(result) + '\n```',
        );
        persistence.completeTurnAndFinishGoal(task.id, started.turnId, 'completed');
        expect(persistence.continueGoalAfterTurn(task.id, started.turnId)).toBeNull();
        const queued = persistence.startNextQueued(task.id);
        expect(queued?.started.text).toBe('unrelated user request');
        const canceled = persistence.cancelTurnAndFinishGoal(task.id, queued!.started.turnId);
        expect(canceled.task).toBeNull();
        expect(persistence.continueGoalAfterTurn(task.id, started.turnId)).toBeNull();
        expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
      } finally {
        persistence.close();
      }
    });

    it('a successful answer without a scoped outcome never completes or auto-restarts a Goal', () => {
      const { persistence } = createPersistence();
      try {
        const task = persistence.createTask('missing evidence');
        const { started } = persistence.startGoalTurn(task.id, 'get a code');
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, started.turnId, stage);
        persistence.appendDelta(task.id, started.turnId, 'reply', '確認コードを教えてください。');
        const done = persistence.completeTurnAndFinishGoal(task.id, started.turnId, 'completed');
        expect(done.task?.goalState).toMatchObject({
          status: 'blocked',
          report: { status: 'blocked' },
        });
        expect(done.event).toMatchObject({
          state: 'completed',
          message: { content: '確認コードを教えてください。' },
        });
        expect(persistence.continueGoalAfterTurn(task.id, started.turnId)).toBeNull();
      } finally {
        persistence.close();
      }
    });

    it('does not count the time the app stayed closed as Goal time after a restart (issue #1596)', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('goal closed time');
      const goal = persistence.startGoalTurn(task.id, '閉じていた時間を含めない');
      persistence.close();

      const tamper = new Database(path);
      tamper
        .prepare('UPDATE tasks SET goal_updated_at = ? WHERE id = ?')
        .run('2026-01-01T00:00:00.000Z', task.id);
      tamper
        .prepare('UPDATE turns SET updated_at = ? WHERE id = ?')
        .run('2026-01-01T00:00:30.000Z', goal.started.turnId);
      tamper.close();

      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.interruptActiveTurns()).toBe(1);
        expect(reopened.getTask(task.id).goalState?.timeUsedSeconds).toBe(30);
      } finally {
        reopened.close();
      }
    });

    it('counts the time the app stayed open while a Goal Turn recorded no activity', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      let client: SqlitePersistenceClient | null = null;
      try {
        const at = (minutes: number) =>
          vi.setSystemTime(Date.parse('2026-01-01T00:00:00.000Z') + minutes * 60_000);
        at(0);
        const { persistence, path } = createPersistence();
        client = persistence;
        const task = persistence.createTask('goal open time');
        const goal = persistence.startGoalTurn(task.id, '承認待ちの時間を含める');
        const turnUpdatedAt = () => {
          const reader = new Database(path);
          try {
            return (
              reader
                .prepare('SELECT updated_at FROM turns WHERE id = ?')
                .get(goal.started.turnId) as { updated_at: string }
            ).updated_at;
          } finally {
            reader.close();
          }
        };

        // The timer keeps the time current, so a crash loses at most one interval.
        at(30);
        persistence.recordActiveGoalTurnTime();
        expect(turnUpdatedAt()).toBe('2026-01-01T00:30:00.000Z');

        // A normal quit records the closing time.
        at(60);
        persistence.close();

        // A launch that fails before interrupting the old Turn must not extend it.
        at(600);
        new SqlitePersistenceClient(path).close();
        expect(turnUpdatedAt()).toBe('2026-01-01T01:00:00.000Z');

        at(1_200);
        client = new SqlitePersistenceClient(path);
        expect(client.interruptActiveTurns()).toBe(1);
        expect(client.getTask(task.id).goalState?.timeUsedSeconds).toBe(3_600);
      } finally {
        client?.close();
        vi.useRealTimers();
      }
    });

    it('binds Goal lifecycle controls to its Turn and records terminal usage', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('goal lifecycle');

      const first = persistence.startGoalTurn(task.id, '検索UIを完成させる');
      expect(first.task.goalState).toMatchObject({
        objective: '検索UIを完成させる',
        status: 'active',
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
      });
      expect(() => persistence.startGoalTurn(task.id, '二重開始')).toThrow(TurnActiveError);
      const startedAt = first.task.goalState?.startedAt;
      expect(persistence.pauseGoalAndCancelTurn(task.id, first.started.turnId)).toMatchObject({
        task: { goalState: { status: 'paused' } },
        canceledEvent: { type: 'turn.completed', state: 'canceled' },
      });
      const resumed = persistence.resumeGoalTurn(task.id);
      expect(resumed.task.goalState).toMatchObject({
        status: 'active',
        startedAt,
      });
      expect(() => persistence.resumeGoalTurn(task.id)).toThrow(TurnActiveError);
      persistence.recordTurnProviderUsage(task.id, resumed.started.turnId, {
        inputTokens: 12,
        outputTokens: 8,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        providerCost: null,
        source: 'provider_api',
      });
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, resumed.started.turnId, stage);
      persistence.appendDelta(
        task.id,
        resumed.started.turnId,
        'goal-final',
        '確認済み\n\n```sprint-goal\n' +
          JSON.stringify({
            turnId: resumed.started.turnId,
            status: 'achieved',
            summary: 'UIの期待値と一致した',
          }) +
          '\n```',
      );
      const completed = persistence.completeTurnAndFinishGoal(
        task.id,
        resumed.started.turnId,
        'completed',
      );
      expect(completed.task?.goalState).toMatchObject({
        status: 'completed',
        tokensUsed: 20,
      });
      const queuedTask = persistence.createTask('goal queue handoff');
      const queuedGoal = persistence.startGoalTurn(queuedTask.id, 'Goal実行中のキューを引き継ぐ');
      persistence.queueInput(queuedTask.id, 'Goal停止後に続ける', 'goal-queue-1');
      const pausedWithQueue = persistence.pauseGoalAndCancelTurn(
        queuedTask.id,
        queuedGoal.started.turnId,
      );
      expect(pausedWithQueue.next?.started.text).toBe('Goal停止後に続ける');
      expect(persistence.snapshot(queuedTask.id).activeTurn?.turnId).toBe(
        pausedWithQueue.next?.started.turnId,
      );
      if (pausedWithQueue.next !== null)
        finishTurn(persistence, queuedTask.id, pausedWithQueue.next.started.turnId);
      const canceledTask = persistence.createTask('goal canceled by turn control');
      const canceledGoal = persistence.startGoalTurn(canceledTask.id, '通常停止でもGoalを止める');
      expect(
        persistence.cancelTurnAndFinishGoal(canceledTask.id, canceledGoal.started.turnId).task
          ?.goalState,
      ).toMatchObject({ status: 'paused' });
      const interruptedTask = persistence.createTask('interrupted goal');
      persistence.startGoalTurn(interruptedTask.id, '再起動後も状態を正しく保つ');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.initializeMutationRecovery('goal-recovery-instance', new Date().toISOString());
      expect(reopened.getTask(task.id).goalState).toMatchObject({
        objective: '検索UIを完成させる',
        status: 'completed',
        tokenBudget: null,
        tokensUsed: 20,
      });
      expect(reopened.getTask(interruptedTask.id).goalState).toMatchObject({ status: 'paused' });
      expect(reopened.snapshot(interruptedTask.id).activeTurn).toBeNull();
      expect(reopened.clearGoal(task.id)).toMatchObject({ goal: null, goalState: null });
      const legacyLongGoal = '旧'.repeat(4_001);
      const legacyTask = reopened.createTask('legacy long goal setter');
      expect(reopened.setGoal(legacyTask.id, legacyLongGoal).goalState).toMatchObject({
        objective: legacyLongGoal,
        status: 'paused',
      });
      reopened.close();
    });

    it('pins Skill revisions for drafts, Turns, queued input, and restart recovery', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('skills');
      const selection = {
        kind: 'chat' as const,
        ref: {
          source: 'agents' as const,
          skillId: 'reviewer',
          digest: 'a'.repeat(64),
        },
      };
      const resolved = {
        selection,
        name: 'Reviewer',
        description: 'Review code',
        content: '---\nname: reviewer\ndescription: Review code\n---\n\nReview carefully.',
        packagePath: '/tmp/sprint-coder-skill-revisions/agents/reviewer/a',
        activationPolicy: 'manual' as const,
        compatibility: {
          profile: 'portable' as const,
          runtimeSupport: {
            codex: 'full' as const,
            claude: 'full' as const,
            grok: 'full' as const,
            provider: 'full' as const,
          },
          features: ['standard:description', 'standard:name'],
          requestedTools: [],
          warnings: [],
          blockers: [],
          requiresConversion: false,
          nativeModeConsentRequired: false,
        },
      };
      persistence.setDraftSkillSelections(task.id, [selection]);
      expect(persistence.getDraftSkillSelections(task.id)).toEqual([selection]);

      const active = persistence.startTurn(task.id, 'review now', [resolved]);
      expect(active.skills).toEqual([resolved]);
      expect(persistence.getTurnSkills(task.id, active.turnId)).toEqual([resolved]);
      persistence.cancelTurn(task.id, active.turnId);
      const goalTurn = persistence.startGoalTurn(task.id, 'review goal', [resolved]);
      expect(goalTurn.started.skills).toEqual([resolved]);
      expect(persistence.getTurnSkills(task.id, goalTurn.started.turnId)).toEqual([resolved]);
      persistence.cancelTurn(task.id, goalTurn.started.turnId);
      persistence.queueInput(task.id, 'review later', 'q-skills', [resolved]);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getDraftSkillSelections(task.id)).toEqual([selection]);
      expect(reopened.snapshot(task.id).queued).toEqual([
        { ordinal: 1, text: 'review later', skills: [selection] },
      ]);
      const queued = reopened.startNextQueued(task.id)?.started;
      expect(queued?.skills).toEqual([resolved]);
      expect(reopened.getTurnSkills(task.id, queued!.turnId)).toEqual([resolved]);
      reopened.close();
    });

    it('pins auto Skill candidates once and records activation without allowing replay', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('auto-skills');
      const candidate = reviewerFixture();
      persistence.setAutoSkillProvider?.(() => [candidate]);
      const projected = persistence.previewTurn(task.id, 'review this', [], []);
      const started = persistence.startTurn(task.id, 'review this');
      expect(projected.autoSkills).toEqual(started.autoSkills);
      const boundCandidate = { ...candidate, content: 'Review review this carefully.' };
      expect(started.autoSkills).toEqual([boundCandidate]);
      expect(persistence.hasTurnAutoSkillSet(task.id, started.turnId)).toBe(true);
      expect(persistence.getTurnAutoSkills(task.id, started.turnId)).toEqual([boundCandidate]);
      expect(
        persistence.activateTurnAutoSkill(task.id, started.turnId, {
          skillId: 'reviewer',
          digest: 'b'.repeat(64),
        }),
      ).toMatchObject({
        skill: { instructions: boundCandidate.content },
        event: { type: 'skill.activated', name: 'Reviewer' },
      });
      expect(() =>
        persistence.activateTurnAutoSkill(task.id, started.turnId, {
          skillId: 'reviewer',
          digest: 'b'.repeat(64),
        }),
      ).toThrow(/already consumed/u);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTurnAutoSkills(task.id, started.turnId)).toEqual([boundCandidate]);
      expect(reopened.snapshot(task.id).activatedSkills).toEqual([
        {
          turnId: started.turnId,
          ref: candidate.selection.ref,
          name: 'Reviewer',
        },
      ]);
      reopened.close();
    });

    it('seals an empty auto Skill set so it cannot be replaced after Turn acceptance', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('empty-auto-skills');
      const started = persistence.startTurn(task.id, 'plain request');
      expect(started.autoSkills).toEqual([]);
      expect(persistence.hasTurnAutoSkillSet(task.id, started.turnId)).toBe(true);
      expect(() => persistence.pinTurnAutoSkills(task.id, started.turnId, [])).toThrow(
        /already pinned/u,
      );
      persistence.close();
    });

    it('creates one immutable context seal at the actual Turn boundary', () => {
      const { persistence } = createPersistence();
      const project = persistence.createProject('Context Project');
      const instruction = persistence.setProjectInstruction({
        projectId: project.id,
        expectedRevision: project.revision,
        instruction: 'Always preserve the public API.',
      });
      const task = persistence.createTask('sealed task', false, project.id);

      const started = persistence.startTurn(task.id, 'implement it');
      const originalManifest = persistence.getContextSealManifest('turn', started.turnId);
      const firstRead = persistence.prepareContext(task.id, started.turnId);
      const secondRead = persistence.prepareContext(task.id, started.turnId);

      expect(originalManifest).toMatchObject({
        sealId: started.sealId,
        taskId: task.id,
        projectId: project.id,
        projectRevision: instruction.revision,
        projectContextEpoch: instruction.contextEpoch,
        items: [
          expect.objectContaining({
            kind: 'instruction',
            authority: 'user',
            included: true,
            content: 'Always preserve the public API.',
          }),
        ],
      });
      expect(firstRead).toEqual(secondRead);
      expect(firstRead.usageEvents).toEqual([]);
      expect(firstRead.projectItems).toEqual([
        expect.objectContaining({
          id: `project:${project.id}:instruction`,
          kind: 'instruction',
          authority: 'user',
          localOnly: false,
          content: 'Always preserve the public API.',
        }),
      ]);
      expect(firstRead.projectSnapshotDigest).toBe(originalManifest.candidateSnapshotDigest);
      expect(persistence.listProjectContextManifests(task.id)).toEqual([
        expect.objectContaining({
          turnId: started.turnId,
          projectId: project.id,
          sealedDigest: originalManifest.sealedDigest,
        }),
      ]);
      expect(persistence.getProjectContextManifest(task.id, started.turnId)).toMatchObject({
        turnId: started.turnId,
        taskId: task.id,
        projectId: project.id,
        items: [expect.objectContaining({ content: 'Always preserve the public API.' })],
      });
      const otherTask = persistence.createTask('other');
      expect(() => persistence.getProjectContextManifest(otherTask.id, started.turnId)).toThrow(
        'Turn not found',
      );

      const finalUsage = started.contextUsageEvents.at(-1);
      expect(finalUsage).toMatchObject({
        type: 'context.usage',
        usage: expect.objectContaining({ projectTokens: expect.any(Number) }),
      });

      persistence.setProjectInstruction({
        projectId: project.id,
        expectedRevision: instruction.revision,
        instruction: 'A newer instruction.',
      });
      expect(persistence.getContextSealManifest('turn', started.turnId)).toEqual(originalManifest);
      persistence.close();
    });

    it('seals the Skill catalog once and reuses it for every read of the same Turn', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('catalog seal');
      let catalog = JSON.stringify({
        schema: 'sprint-coder.skill-catalog.v1',
        authority: 'none',
        revision: 'first',
        items: [{ id: 'skill-a', enabled: true, selected: false }],
      });
      persistence.setSkillCatalogContextProvider(() => catalog);

      const first = persistence.startTurn(task.id, 'first');
      const sealed = persistence
        .prepareContext(task.id, first.turnId)
        .fragments.find(({ id }) => id.endsWith(':skill-catalog'));
      expect(sealed).toMatchObject({ source: 'background', trust: 'assistant', content: catalog });
      const finalUsage = first.contextUsageEvents.at(-1);
      expect(finalUsage?.type).toBe('context.usage');
      if (finalUsage?.type === 'context.usage')
        expect(
          finalUsage.usage.fragments.find(({ source }) => source === 'background')?.tokens,
        ).toBe(Math.ceil([...catalog].length / 3));
      catalog = JSON.stringify({
        schema: 'sprint-coder.skill-catalog.v1',
        authority: 'none',
        revision: 'second',
        items: [{ id: 'skill-b', enabled: false, selected: false }],
      });
      expect(
        persistence
          .prepareContext(task.id, first.turnId)
          .fragments.find(({ id }) => id.endsWith(':skill-catalog'))?.content,
      ).toContain('"revision":"first"');

      persistence.cancelTurn(task.id, first.turnId);
      const second = persistence.startTurn(task.id, 'second');
      expect(
        persistence
          .prepareContext(task.id, second.turnId)
          .fragments.find(({ id }) => id.endsWith(':skill-catalog'))?.content,
      ).toContain('"revision":"second"');
      persistence.close();
    });

    it('registers safe references, seals them, and blocks source Task movement until removal', () => {
      const { persistence, path } = createPersistence();
      const project = persistence.createProject('References');
      const task = persistence.createTask('source');
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-reference-db-')));
      cleanup.push(root);
      const rootStat = statSync(root, { bigint: true });
      const rootIdentity = createHash('sha256')
        .update(
          JSON.stringify([
            'workspace-root-v2',
            rootStat.dev.toString(),
            rootStat.ino.toString(),
            'directory',
          ]),
        )
        .digest('hex');
      writeFileSync(join(root, 'context.txt'), 'trusted by the user, not as an instruction');
      bindMutationWorkspace(persistence, task.id, root, rootIdentity);
      persistence.assignTaskToProject({
        projectId: project.id,
        taskId: task.id,
        expectedProjectId: null,
      });
      const legacy = new Database(path);
      legacy
        .prepare('UPDATE projects SET workspace_roots_configured = 0 WHERE id = ?')
        .run(project.id);
      legacy
        .prepare('UPDATE tasks SET legacy_project_workspace_fallback = 1 WHERE id = ?')
        .run(task.id);
      legacy.close();

      const reference = persistence.addProjectReference({
        projectId: project.id,
        sourceTaskId: task.id,
        relativePath: 'context.txt',
        registeredRootIdentity: rootIdentity,
      });
      expect(reference).toMatchObject({ status: 'healthy', enabled: true });
      expect(() =>
        persistence.unassignTaskFromProject({ taskId: task.id, expectedProjectId: project.id }),
      ).toThrow();

      const started = persistence.startTurn(task.id, 'use the reference');
      expect(persistence.prepareContext(task.id, started.turnId).projectItems).toEqual([
        expect.objectContaining({
          kind: 'reference',
          authority: 'none',
          content: 'trusted by the user, not as an instruction',
        }),
      ]);
      expect(persistence.listProjectReferences(project.id)[0]?.lastSealedDigest).not.toBeNull();
      writeFileSync(join(root, 'context.txt'), 'changed externally');
      expect(persistence.listProjectReferences(project.id)[0]?.status).toBe('changed');

      persistence.removeProjectReference(reference.id, reference.revision);
      persistence.cancelTurn(task.id, started.turnId);
      expect(
        persistence.unassignTaskFromProject({ taskId: task.id, expectedProjectId: project.id }),
      ).toMatchObject({ projectId: null });
      persistence.close();
    });

    it('stores an empty Project manifest for an unassigned Turn and seals Team guidance once', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('unassigned');
      const started = persistence.startTurn(task.id, 'チームで進めて');

      expect(persistence.getContextSealManifest('turn', started.turnId)).toMatchObject({
        projectId: null,
        projectRevision: null,
        projectContextEpoch: null,
        items: [],
      });
      const prepared = persistence.prepareContext(task.id, started.turnId);
      expect(
        prepared.fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      expect(persistence.prepareContext(task.id, started.turnId)).toEqual(prepared);
      persistence.close();
    });

    it('seals Team guidance when English team is separated from Japanese by spaces', () => {
      const { persistence } = createPersistence();
      for (const input of ['team 使える？', 'team　使える？']) {
        const task = persistence.createTask(input);
        const started = persistence.startTurn(task.id, input);
        expect(started.teamTurn, input).toBe(true);
        expect(
          persistence
            .prepareContext(task.id, started.turnId)
            .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
          input,
        ).toHaveLength(1);
      }
      persistence.close();
    });

    it('routes /team with a request through Sprint Coder Team without treating /team alone as a Turn intent', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('slash team');
      const started = persistence.startTurn(task.id, '/team リポジトリを並列調査して');

      expect(started.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, started.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);

      persistence.completeTurn(task.id, started.turnId, 'failed');
      expect(persistence.startTurn(task.id, '/team').teamTurn).toBe(false);
      persistence.close();
    });

    it('seals Team capability for a failure report that starts with English Team', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('team failure report');
      const started = persistence.startTurn(
        task.id,
        'Team作成は完了できませんでした。Teamがfailed状態です。利用可能な別AIへfallbackしてください。',
      );

      expect(started.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, started.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.close();
    });

    it('seals Team capability for a Japanese compound Team creation request', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('team creation compound');
      const started = persistence.startTurn(task.id, 'Codexでチーム編成して');

      expect(started.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, started.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.close();
    });

    it('seals Team capability for an explicit leader/worker role assignment on the first Turn', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('explicit team roles');
      const started = persistence.startTurn(
        task.id,
        'Sprint Coderで現在選択しているモデルをリーダーにしてOllamaのローカルLLMをワーカーにした実装skillを構築して',
      );

      expect(started.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, started.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.close();
    });

    it.each([
      ['部長が担当を雇って絵を描かせます。', true],
      ['担当を雇って2人3件ずつ資料（CSV）と説明を reports/ に書かせます。', true],
      ['担当を雇ってください。', true],
      ['担当を雇ってはいけません。', false],
      ['「担当を雇ってください」という文を添削して。', false],
      ['> 引用文です。\n担当を雇ってください。', false],
      ['    担当を雇ってください。', false],
      ['    担当を雇ってください。\n\nこの例文を添削してください。\n', false],
      ['> 引用文です。\n\n担当を雇ってください。', true],
      ['担当を雇って進める方法を教えて。', false],
    ] as const)(
      'seals Team guidance only for an actual member hiring request: %s',
      (input, teamTurn) => {
        const { persistence } = createPersistence();
        try {
          const task = persistence.createTask('member hiring classification');
          const parsed = turnStartInputSchema.parse({
            taskId: task.id,
            text: input,
            attachmentIds: [],
            attachmentSelectionIdentity: null,
          });
          const started = persistence.startTurn(task.id, parsed.text);
          expect(started.text).toBe(input);
          expect(started.event).toMatchObject({ userMessage: { content: input } });
          expect(persistence.listMessages(task.id)[0]?.content).toBe(input);
          expect(started.teamTurn).toBe(teamTurn);
          const prepared = persistence.prepareContext(task.id, started.turnId);
          expect(prepared.fragments.some(({ content }) => content === input)).toBe(true);
          expect(
            prepared.fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
          ).toHaveLength(teamTurn ? 1 : 0);
          expect(persistence.prepareContext(task.id, started.turnId)).toEqual(prepared);
        } finally {
          persistence.close();
        }
      },
    );

    it('keeps indented queued input intact through IPC parsing, restart and acceptance', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('queued example');
      const text = '    担当を雇ってください。\n\nこの例文を添削してください。\n';
      const parsed = turnQueueInputSchema.parse({ taskId: task.id, text });
      persistence.queueInput(task.id, parsed.text, 'queued-example');
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.snapshot(task.id).queued).toEqual([{ ordinal: 1, text }]);
        const started = reopened.startNextQueued(task.id)?.started;
        expect(started).toMatchObject({
          text,
          teamTurn: false,
          event: { userMessage: { content: text } },
        });
        if (started === undefined) throw new Error('Queued turn was not accepted');
        const prepared = reopened.prepareContext(task.id, started.turnId);
        expect(prepared.fragments.some(({ content }) => content === text)).toBe(true);
        expect(
          prepared.fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
        ).toHaveLength(0);
        expect(reopened.listMessages(task.id)[0]?.content).toBe(text);
      } finally {
        reopened.close();
      }
    });

    it('keeps Team guidance on a short continuation after a failed Team turn', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('team retry');
      const failed = persistence.startTurn(task.id, 'team二人雇ってAIに会話して');
      expect(failed.teamTurn).toBe(true);
      persistence.completeTurn(task.id, failed.turnId, 'failed');

      const continued = persistence.startTurn(task.id, 'continue');
      expect(continued.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, continued.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.completeTurn(task.id, continued.turnId, 'failed');

      const reassigned = persistence.startTurn(task.id, 'codex to ollamanisite');
      expect(reassigned.teamTurn).toBe(true);
      persistence.completeTurn(task.id, reassigned.turnId, 'failed');

      const ordinary = persistence.startTurn(task.id, '通常の依頼です');
      expect(ordinary.teamTurn).toBe(false);
      persistence.completeTurn(task.id, ordinary.turnId, 'failed');
      expect(persistence.startTurn(task.id, 'continue').teamTurn).toBe(false);
      persistence.close();
    });

    it.each(['completed', 'failed', 'canceled'] as const)(
      'keeps Team capability for a short Japanese go-ahead after a %s Team turn',
      (state) => {
        const { persistence } = createPersistence();
        const task = persistence.createTask('team go-ahead');
        const initial = persistence.startTurn(task.id, 'チーム編成して');
        persistence.promoteTaskToTeam(task.id);
        if (state === 'completed') {
          finishTurn(persistence, task.id, initial.turnId);
        } else if (state === 'canceled') {
          persistence.cancelTurn(task.id, initial.turnId);
        } else {
          persistence.completeTurn(task.id, initial.turnId, state);
        }

        const continued = persistence.startTurn(task.id, 'やって');
        expect(continued.teamTurn).toBe(true);
        expect(
          persistence
            .prepareContext(task.id, continued.turnId)
            .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
        ).toHaveLength(1);
        persistence.completeTurn(task.id, continued.turnId, 'failed');

        const ordinary = persistence.startTurn(task.id, '通常の依頼です');
        expect(ordinary.teamTurn).toBe(false);
        persistence.completeTurn(task.id, ordinary.turnId, 'failed');
        expect(persistence.startTurn(task.id, 'やって').teamTurn).toBe(false);
        const otherTask = persistence.createTask('unrelated task');
        expect(persistence.startTurn(otherTask.id, 'やって').teamTurn).toBe(false);
        persistence.close();
      },
    );

    it('keeps Team guidance for follow-up actions against existing Workers', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('team follow-up');
      const initial = persistence.startTurn(task.id, 'Codex teamで2人雇用して挨拶して');
      expect(initial.teamTurn).toBe(true);
      persistence.promoteTaskToTeam(task.id);
      persistence.completeTurn(task.id, initial.turnId, 'failed');

      const workerGreeting = persistence.startTurn(task.id, 'worker同士で挨拶して');
      expect(workerGreeting.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, workerGreeting.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.completeTurn(task.id, workerGreeting.turnId, 'failed');

      const repeatedGreeting = persistence.startTurn(task.id, 'もう一回挨拶して');
      expect(repeatedGreeting.teamTurn).toBe(true);
      expect(
        persistence
          .prepareContext(task.id, repeatedGreeting.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.close();
    });

    // The second request of a real Team run (2026-11-13). It names no Team word, so the text
    // classifier rejects it; only the Task's durable Team record can tell that it is Team work.
    const FOLLOWUP_HIRE_WITHOUT_TEAM_WORD =
      'もう一度お願いします。新しく Worker を 1 人雇い、デスクトップ操作を任せてください（雇う時に desktopControl: true を付ける。役割名は「teamA再確認」）。その Worker は、タイトルが teamA の窓（teamaapp.exe）の A-1 のボタンを 1 回だけ押し、最後に pressed の表示を 1 回読んで報告します。';

    function hireFollowupWorker(persistence: SqlitePersistenceClient, taskId: string) {
      const team = persistence.promoteTaskToTeam(taskId);
      persistence.transitionTeamState(team.id, 'forming');
      persistence.registerTeamWorker({
        teamId: team.id,
        role: 'teamA担当',
        objective: 'Press the A-1 button once.',
        parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      return team;
    }

    function sealedTeamSkillCount(
      persistence: SqlitePersistenceClient,
      taskId: string,
      turnId: string,
    ): number {
      return persistence
        .prepareContext(taskId, turnId)
        .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID).length;
    }

    it.each(['forming', 'active', 'completed'] as const)(
      'seals Team capability for any later Turn of a Task whose %s Team has hired a Worker',
      (state) => {
        expect(isTeamScenarioInput(FOLLOWUP_HIRE_WITHOUT_TEAM_WORD)).toBe(false);
        const { persistence, path } = createPersistence();
        const task = persistence.createTask('team follow-up hire');
        try {
          const initial = persistence.startTurn(
            task.id,
            'チームで進めてください。Worker を 3 人雇って',
          );
          expect(initial.teamTurn).toBe(true);
          const team = hireFollowupWorker(persistence, task.id);
          if (state !== 'forming') persistence.transitionTeamState(team.id, 'active');
          if (state === 'completed') {
            persistence.transitionTeamState(team.id, 'winding_down');
            persistence.transitionTeamState(team.id, 'completed');
          }
          finishTurn(persistence, task.id, initial.turnId);

          const followup = persistence.startTurn(task.id, FOLLOWUP_HIRE_WITHOUT_TEAM_WORD);
          expect(followup.teamTurn).toBe(true);
          expect(sealedTeamSkillCount(persistence, task.id, followup.turnId)).toBe(1);
          finishTurn(persistence, task.id, followup.turnId);

          // The answer comes from the Team record, not from the previous Turn's seal or wording.
          const ordinary = persistence.startTurn(task.id, '通常の依頼です');
          expect(ordinary.teamTurn).toBe(true);
          finishTurn(persistence, task.id, ordinary.turnId);
          persistence.queueInput(task.id, FOLLOWUP_HIRE_WITHOUT_TEAM_WORD, 'team-followup-queue');
        } finally {
          persistence.close();
        }

        const reopened = new SqlitePersistenceClient(path);
        try {
          const queued = reopened.startNextQueued(task.id)?.started;
          if (queued === undefined) throw new Error('Queued turn was not accepted');
          expect(queued.teamTurn).toBe(true);
          expect(sealedTeamSkillCount(reopened, task.id, queued.turnId)).toBe(1);
        } finally {
          reopened.close();
        }
      },
    );

    it('keeps Team capability out of Tasks without a hired Team, and in a failed Team', () => {
      const { persistence } = createPersistence();
      try {
        // An ordinary Task never gains the Team Skill from the follow-up wording alone.
        const plain = persistence.createTask('ordinary task');
        const plainTurn = persistence.startTurn(plain.id, FOLLOWUP_HIRE_WITHOUT_TEAM_WORD);
        expect(plainTurn.teamTurn).toBe(false);
        expect(sealedTeamSkillCount(persistence, plain.id, plainTurn.turnId)).toBe(0);
        finishTurn(persistence, plain.id, plainTurn.turnId);
        expect(persistence.startTurn(plain.id, '通常の依頼です').teamTurn).toBe(false);

        // Opening the Team view promotes a draft Team with no Worker: that alone is not Team work.
        const draft = persistence.createTask('draft team');
        persistence.promoteTaskToTeam(draft.id);
        const draftTurn = persistence.startTurn(draft.id, FOLLOWUP_HIRE_WITHOUT_TEAM_WORD);
        expect(draftTurn.teamTurn).toBe(false);
        expect(sealedTeamSkillCount(persistence, draft.id, draftTurn.turnId)).toBe(0);

        // A failed Team is hired into again like a completed one (issue #1269), so its Leader keeps
        // the Team tools and Skill whatever the wording: the hire re-forms the Team, or says what
        // the failed run left to settle first.
        const failed = persistence.createTask('failed team');
        const failedTeam = hireFollowupWorker(persistence, failed.id);
        persistence.transitionTeamState(failedTeam.id, 'failed');
        const failedTurn = persistence.startTurn(failed.id, FOLLOWUP_HIRE_WITHOUT_TEAM_WORD);
        expect(failedTurn.teamTurn).toBe(true);
        expect(sealedTeamSkillCount(persistence, failed.id, failedTurn.turnId)).toBe(1);

        // Another Task's Team never leaks into an unrelated Task.
        const hired = persistence.createTask('hired team');
        hireFollowupWorker(persistence, hired.id);
        const unrelated = persistence.createTask('unrelated task');
        expect(persistence.startTurn(unrelated.id, '通常の依頼です').teamTurn).toBe(false);
      } finally {
        persistence.close();
      }
    });

    it('derives Team guidance at dequeue time for a legacy v55 queued payload', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('legacy queue');
      persistence.queueInput(task.id, 'placeholder', 'legacy-team-queue');
      const legacy = new Database(path);
      legacy
        .prepare(
          "UPDATE input_queue SET payload_json = ?, payload_digest = '' WHERE task_id = ? AND state = 'queued'",
        )
        .run(JSON.stringify({ text: 'チームで進めて', skills: [] }), task.id);
      legacy.close();

      const started = persistence.startNextQueued(task.id)?.started;
      expect(started).toBeDefined();
      expect(
        persistence
          .prepareContext(task.id, started!.turnId)
          .fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID),
      ).toHaveLength(1);
      persistence.close();
    });

    it('rolls back the whole Turn when context sealing fails', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('rollback');
      const setup = new Database(path);
      setup.exec(`
        CREATE TRIGGER reject_context_seal
        BEFORE INSERT ON context_seals
        BEGIN
          SELECT RAISE(ABORT, 'seal rejected');
        END;
      `);
      setup.close();

      expect(() => persistence.startTurn(task.id, 'must roll back')).toThrow('seal rejected');
      expect(persistence.listMessages(task.id)).toEqual([]);
      expect(persistence.listEventsAfter(task.id, 0)).toEqual([]);
      expect(persistence.getActiveTurnId(task.id)).toBeNull();
      persistence.close();
    });

    it('keeps a tampered queued row queued and creates no Turn', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('queue integrity');
      persistence.queueInput(task.id, 'original queued text', 'queue-integrity');
      const tamper = new Database(path);
      tamper
        .prepare("UPDATE input_queue SET payload_json = ? WHERE task_id = ? AND state = 'queued'")
        .run(JSON.stringify({ text: 'tampered', skills: [] }), task.id);
      tamper.close();

      expect(() => persistence.startNextQueued(task.id)).toThrow(
        'Queued input payload integrity check failed',
      );
      expect(persistence.getActiveTurnId(task.id)).toBeNull();
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection
          .prepare(
            'SELECT state, count(*) AS count FROM input_queue WHERE task_id = ? GROUP BY state',
          )
          .get(task.id),
      ).toEqual({ state: 'queued', count: 1 });
      expect(inspection.prepare('SELECT count(*) AS count FROM context_seals').get()).toEqual({
        count: 0,
      });
      inspection.close();
      persistence.close();
    });

    it.each(['cancel', 'replace'] as const)(
      'preserves one canceled Turn notice after reopening (%s)',
      (mode) => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const active = persistence.startTurn(task.id, 'post a fixture');
        const notice = 'GitHubから結果を確認できませんでした。';
        let nextTurnId: string | undefined;
        try {
          const terminal =
            mode === 'cancel'
              ? persistence.cancelTurnAndFinishGoal(task.id, active.turnId, notice).event
              : (() => {
                  const result = persistence.replaceActiveTurn(
                    task.id,
                    active.turnId,
                    'next request',
                    [],
                    false,
                    notice,
                  );
                  nextTurnId = result.started.turnId;
                  return result.canceledEvent;
                })();
          expect(terminal).toMatchObject({
            type: 'turn.completed',
            state: 'canceled',
            message: { turnId: active.turnId, author: 'assistant', content: notice },
          });
          expect(terminal?.seq).toBe(
            persistence
              .listEventsAfter(task.id, 0)
              .find((event) => event.type === 'turn.completed' && event.turnId === active.turnId)
              ?.seq,
          );
          expect(
            persistence.cancelTurnAndFinishGoal(task.id, active.turnId, notice).event,
          ).toBeNull();
        } finally {
          persistence.close();
        }
        const reopened = new SqlitePersistenceClient(path);
        try {
          expect(
            reopened.listMessages(task.id).filter(({ author }) => author === 'assistant'),
          ).toEqual([expect.objectContaining({ turnId: active.turnId, content: notice })]);
          if (nextTurnId !== undefined) expect(reopened.getActiveTurnId(task.id)).toBe(nextTurnId);
        } finally {
          reopened.close();
        }
      },
    );

    it('rolls back stop-and-send cancellation when the replacement seal cannot commit', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('replace atomically');
      const active = persistence.startTurn(task.id, 'old request');
      const setup = new Database(path);
      setup.exec(`
        CREATE TRIGGER reject_replacement_seal
        BEFORE INSERT ON context_seals
        BEGIN
          SELECT RAISE(ABORT, 'replacement seal rejected');
        END;
      `);
      setup.close();

      expect(() => persistence.replaceActiveTurn(task.id, active.turnId, 'new request')).toThrow(
        'replacement seal rejected',
      );
      expect(persistence.getActiveTurnId(task.id)).toBe(active.turnId);
      expect(
        persistence.listEventsAfter(task.id, 0).filter(({ type }) => type === 'turn.completed'),
      ).toEqual([]);
      persistence.close();
    });

    it('pauses the Goal before starting an unrelated stop-and-send Turn', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('Goal replacement');
      const goal = persistence.startGoalTurn(task.id, 'original objective');
      const replacement = persistence.replaceActiveTurn(
        task.id,
        goal.started.turnId,
        'unrelated request',
      );
      expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, replacement.started.turnId, stage);
      persistence.completeTurnAndFinishGoal(task.id, replacement.started.turnId, 'completed');
      expect(persistence.getTask(task.id).goalState?.status).toBe('paused');
      persistence.close();
    });

    it('keeps shown images per Turn across restarts and cascades Turn and Task deletion', () => {
      const { persistence, path } = createPersistence();
      const first = persistence.createTask().id;
      const second = persistence.createTask().id;
      const bytes = Buffer.from('89504e470d0a1a0a01020304', 'hex');
      const show = (taskId: string) => {
        const { turnId } = persistence.startTurn(taskId, '画像を見せて');
        const input = { taskId, turnId, caption: '図', bytes };
        const saved = persistence.recordShownImage(input);
        if ('limit' in saved) throw new Error('unexpected limit');
        expect(persistence.recordShownImage(input)).toEqual({ id: saved.id, event: null });
        expect(saved.event).toMatchObject({
          type: 'image.shown',
          taskId,
          turnId,
          image: { id: saved.id, caption: '図' },
        });
        expect(() =>
          persistence.recordShownImage({ ...input, taskId: taskId === first ? second : first }),
        ).toThrow();
        finishTurn(persistence, taskId, turnId);
        return { turnId, id: saved.id };
      };
      const a = show(first),
        b = show(first),
        c = show(second);
      expect(new Set([a.id, b.id, c.id]).size).toBe(3);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listShownImages(first)).toMatchObject([a, b]);
      expect(reopened.listShownImages(second)).toMatchObject([c]);
      expect(reopened.readShownImage(first, b.id)).toEqual(bytes);
      expect(reopened.readShownImage(first, c.id)).toBeNull();
      const events = reopened.listEventsAfter(first, 0).filter((e) => e.type === 'image.shown');
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toMatch(/bytes|base64|data:image/i);
      reopened.close();
      const db = new Database(path);
      try {
        db.pragma('foreign_keys = ON');
        db.prepare('DELETE FROM turns WHERE id = ?').run(a.turnId);
        db.prepare('DELETE FROM tasks WHERE id = ?').run(second);
        expect(db.prepare('SELECT id FROM shown_images').all()).toEqual([{ id: b.id }]);
      } finally {
        db.close();
      }
    });

    it('bounds shown images by count and total canonical bytes without extra events', () => {
      const { persistence } = createPersistence();
      try {
        const taskId = persistence.createTask().id;
        for (const limit of ['count', 'bytes']) {
          const { turnId } = persistence.startTurn(taskId, '画像');
          const save = (value: number) => {
            const bytes = Buffer.alloc(limit === 'count' ? 32 : 5 * 1024 * 1024, value);
            Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
            return persistence.recordShownImage({ taskId, turnId, bytes, caption: null });
          };
          const count = limit === 'count' ? 4 : 3;
          for (let i = 0; i < count; i++) expect(save(i)).toHaveProperty('id');
          expect(save(count)).toEqual({ limit });
          expect(save(0)).toMatchObject({ event: null });
          expect(
            persistence
              .listEventsAfter(taskId, 0)
              .filter((e) => e.type === 'image.shown' && e.turnId === turnId),
          ).toHaveLength(count);
          finishTurn(persistence, taskId, turnId);
        }
      } finally {
        persistence.close();
      }
    });

    it('takes custody of a generated image and announces it on the Turn event stream', () => {
      // issue #11. The bytes come from a directory the Codex CLI owns, so their *contents* are the
      // only thing worth trusting — hence the magic-byte gate rather than a filename check.
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('payload'),
      ]);
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const started = persistence.startTurn(task.id, '画像を生成して');

      const recorded = persistence.recordGeneratedImage({
        taskId: task.id,
        turnId: started.turnId,
        bytes: png,
      });
      expect(recorded).not.toBeNull();
      expect(recorded?.event.type).toBe('image.generated');
      expect(recorded?.image.mimeType).toBe('image/png');
      expect(recorded?.image.byteLength).toBe(png.byteLength);

      expect(persistence.listGeneratedImages(task.id)).toHaveLength(1);
      expect(persistence.readGeneratedImage('other-task', recorded!.image.id)).toBeNull();
      const read = persistence.readGeneratedImage(task.id, recorded!.image.id);
      expect(read?.bytes.equals(png)).toBe(true);
      persistence.close();
    });

    it('stores the same image once, so a re-run cannot pile up copies or events', () => {
      // The id is a content digest, which is what makes this free rather than a lookup.
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('same'),
      ]);
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const started = persistence.startTurn(task.id, '画像を生成して');
      const input = { taskId: task.id, turnId: started.turnId, bytes: png };

      expect(persistence.recordGeneratedImage(input)).not.toBeNull();
      expect(persistence.recordGeneratedImage(input)).toBeNull();
      expect(persistence.listGeneratedImages(task.id)).toHaveLength(1);
      persistence.close();
    });

    it('refuses anything that is not a PNG by its magic bytes', () => {
      // A file extension is a filter, never evidence — and these bytes end up in a `data:` URL in
      // the renderer, so "display a generated image" must not become "render whatever landed there".
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const started = persistence.startTurn(task.id, '画像を生成して');
      for (const bytes of [
        Buffer.from('<svg onload=alert(1)></svg>'),
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), // JPEG
        Buffer.from([0x89, 0x50, 0x4e, 0x47]), // truncated signature
        Buffer.alloc(0),
      ]) {
        expect(
          persistence.recordGeneratedImage({ taskId: task.id, turnId: started.turnId, bytes }),
        ).toBeNull();
      }
      expect(persistence.listGeneratedImages(task.id)).toEqual([]);
      persistence.close();
    });

    it('returns null for an unknown image id rather than throwing', () => {
      const { persistence } = createPersistence();
      expect(persistence.readGeneratedImage('task', 'a'.repeat(64))).toBeNull();
      persistence.close();
    });

    it('names a new Task from its first message without implicitly setting its Goal', () => {
      // issue #4: the only path that ever set a Task title was the header's inline rename, so the
      // sidebar filled up with rows all reading "新しいタスク".
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      expect(task.title).toBe('新しいタスク');
      expect(task.hasConversation).toBe(false);
      expect(persistence.listTasks()[0]?.hasConversation).toBe(false);

      const started = persistence.startTurn(task.id, 'ログイン画面のバグを直して');
      expect(started.renamedTask?.title).toBe('ログイン画面のバグを直して');
      expect(started.renamedTask?.goal).toBeNull();
      expect(started.renamedTask?.hasConversation).toBe(true);
      expect(persistence.getTask(task.id).title).toBe('ログイン画面のバグを直して');
      expect(persistence.getTask(task.id).goal).toBeNull();
      expect(persistence.listTasks()[0]?.hasConversation).toBe(true);
      persistence.close();
    });

    it('never renames again after the first message', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const first = persistence.startTurn(task.id, '最初の依頼');
      finishTurn(persistence, task.id, first.turnId);

      const second = persistence.startTurn(task.id, '全く違う二通目の内容');
      expect(second.renamedTask).toBeUndefined();
      expect(persistence.getTask(task.id).title).toBe('最初の依頼');
      expect(persistence.getTask(task.id).goal).toBeNull();
      persistence.close();
    });

    it('preserves an explicit Goal when the first message starts the Task', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.setGoal(task.id, '先に決めたGoal');

      persistence.startTurn(task.id, '最初の依頼');

      expect(persistence.getTask(task.id).goal).toBe('先に決めたGoal');
      persistence.close();
    });

    it('does not derive a Goal from normal messages', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const first = persistence.startTurn(task.id, '最初の依頼');
      finishTurn(persistence, task.id, first.turnId);
      persistence.setGoal(task.id, '');

      persistence.startTurn(task.id, '後続メッセージ');

      expect(persistence.getTask(task.id).goal).toBeNull();
      persistence.close();
    });

    it('never overwrites a title the user set by hand', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.renameTask(task.id, '自分で付けた名前');

      const started = persistence.startTurn(task.id, 'この内容では上書きされないはず');
      expect(started.renamedTask).toBeUndefined();
      expect(persistence.getTask(task.id).title).toBe('自分で付けた名前');
      persistence.close();
    });

    it('replaces the local fallback with a generated title while the title is still automatic', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.startTurn(task.id, 'この長い依頼から仮タイトルが作られる');

      const renamed = persistence.applyGeneratedTaskTitle(task.id, 'モデル生成タイトル');

      expect(renamed?.title).toBe('モデル生成タイトル');
      expect(persistence.getTask(task.id).title).toBe('モデル生成タイトル');
      persistence.close();
    });

    it('discards a generated title when the user renamed the Task while generation was running', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.startTurn(task.id, 'この依頼から仮タイトルが作られる');
      persistence.renameTask(task.id, 'ユーザーが決めた名前');

      expect(persistence.applyGeneratedTaskTitle(task.id, '遅れて届いたモデル名')).toBeNull();
      expect(persistence.getTask(task.id).title).toBe('ユーザーが決めた名前');
      persistence.close();
    });

    it('respects a manual rename that happens to match the placeholder', () => {
      // Guarded by title_source rather than by comparing against the placeholder string: a user who
      // renames a Task to literally "新しいタスク" still owns that name.
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.renameTask(task.id, '新しいタスク');

      expect(persistence.startTurn(task.id, '上書きされないはず').renamedTask).toBeUndefined();
      expect(persistence.getTask(task.id).title).toBe('新しいタスク');
      persistence.close();
    });

    it('keeps an explicit createTask title out of auto-naming', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('呼び出し側が決めた名前');

      expect(persistence.startTurn(task.id, '上書きされないはず').renamedTask).toBeUndefined();
      expect(persistence.getTask(task.id).title).toBe('呼び出し側が決めた名前');
      persistence.close();
    });

    it('leaves the placeholder and stays eligible when a message yields no usable title', () => {
      // "命名に失敗しても会話自体は継続する": the Turn starts normally, the title is untouched, and
      // the *next* message still gets a chance to name the Task.
      const { persistence } = createPersistence();
      const task = persistence.createTask();

      const first = persistence.startTurn(task.id, '```\njust code\n```');
      expect(first.turnId).toBeTruthy();
      expect(first.renamedTask).toBeUndefined();
      expect(persistence.getTask(task.id).title).toBe('新しいタスク');
      finishTurn(persistence, task.id, first.turnId);

      const second = persistence.startTurn(task.id, '今度は名前になる依頼');
      expect(second.renamedTask?.title).toBe('今度は名前になる依頼');
      persistence.close();
    });

    it('persists only explicitly recorded failure diagnostics without private stderr content', () => {
      const { persistence, path } = createPersistence();
      const successfulTask = persistence.createTask('successful');
      const successfulTurn = persistence.startTurn(successfulTask.id, 'done');
      finishTurn(persistence, successfulTask.id, successfulTurn.turnId);
      expect(persistence.getRuntimeFailureDiagnostic({ taskId: successfulTask.id })).toBeNull();

      const failedTask = persistence.createTask('failed');
      const failedTurn = persistence.startTurn(failedTask.id, 'fail safely');
      const diagnosticId = randomUUID();
      persistence.recordRuntimeFailureDiagnostic(failedTask.id, failedTurn.turnId, {
        version: 1,
        diagnosticId,
        runtimeKind: 'codex',
        failureStage: 'protocol_error',
        elapsedMs: 1234,
        appVersion: '0.2.1',
        cliVersion: 'codex 1.2.3',
        teamMcp: { enabled: true, status: 'configured' },
        lastRecognizedNotification: 'turn/started',
        lastReceivedNotification: '[unsupported]',
        unsupportedNotificationCount: 1,
        stderrObserved: true,
        stderrTruncated: false,
        codexIsolation: {
          userConfigSnapshot: 'copied',
          selectedSkillCount: 2,
          disabledUnexpectedSkillCount: 1,
          verified: true,
        },
        recordedAt: new Date().toISOString(),
        reasonCode: 'invalid_project_context_authority',
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      const persisted = reopened.getRuntimeFailureDiagnostic({ diagnosticId });
      expect(persisted).toMatchObject({
        diagnosticId,
        taskId: failedTask.id,
        turnId: failedTurn.turnId,
        failureStage: 'protocol_error',
        unsupportedNotificationCount: 1,
        reasonCode: 'invalid_project_context_authority',
        codexIsolation: {
          userConfigSnapshot: 'copied',
          selectedSkillCount: 2,
          disabledUnexpectedSkillCount: 1,
          verified: true,
        },
      });
      expect(persisted?.runtimeKind).toBe('codex');
      if (persisted?.runtimeKind !== 'codex') throw new Error('Expected a Codex diagnostic');
      expect(persisted.stderrObserved).toBe(true);
      expect(JSON.stringify(persisted)).not.toContain('abcdefghijkl');
      expect(JSON.stringify(persisted)).not.toContain('/Users/example');
      reopened.close();
    });

    it('rejects oversized diagnostic JSON at the DB boundary and skips tampered rows', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('diagnostic limits');
      const turn = persistence.startTurn(task.id, 'fail');
      persistence.recordRuntimeFailureDiagnostic(task.id, turn.turnId, {
        version: 1,
        diagnosticId: randomUUID(),
        runtimeKind: 'codex',
        failureStage: 'abnormal_exit',
        elapsedMs: 1,
        appVersion: '0.2.1',
        cliVersion: 'codex-cli 1.2.3',
        teamMcp: { enabled: false, status: 'not_configured' },
        lastRecognizedNotification: null,
        lastReceivedNotification: null,
        unsupportedNotificationCount: 0,
        stderrObserved: false,
        stderrTruncated: false,
        recordedAt: new Date().toISOString(),
      });
      persistence.close();

      const raw = new Database(path);
      expect(() =>
        raw
          .prepare('UPDATE runtime_failure_diagnostics SET diagnostic_json = ? WHERE turn_id = ?')
          .run('x'.repeat(16 * 1024 + 1), turn.turnId),
      ).toThrow();
      raw.pragma('ignore_check_constraints = ON');
      raw
        .prepare('UPDATE runtime_failure_diagnostics SET diagnostic_json = ? WHERE turn_id = ?')
        .run('x'.repeat(16 * 1024 + 1), turn.turnId);
      raw.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getRuntimeFailureDiagnostic({ taskId: task.id })).toBeNull();
      reopened.close();
    });

    it('persists one safe Provider diagnostic per Turn and scopes exact reads to the Task', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('provider diagnostic');
      const turn = persistence.startTurn(task.id, 'private prompt canary');
      const diagnostic = buildProviderFailureDiagnostic({
        cause: {
          failureStage: 'provider_error',
          category: 'provider_unavailable',
          retryable: true,
          providerCode: 'http_503',
          modelPreparation: 'completed',
        },
        providerId: 'ollama',
        profileId: 'ollama',
        elapsedMs: 45_072,
        appVersion: '0.4.0',
      });
      const persisted = persistence.recordRuntimeFailureDiagnostic(
        task.id,
        turn.turnId,
        diagnostic,
      );
      const duplicate = persistence.recordRuntimeFailureDiagnostic(
        task.id,
        turn.turnId,
        buildProviderFailureDiagnostic({
          cause: {
            failureStage: 'network',
            category: 'network',
            retryable: true,
            providerCode: null,
            modelPreparation: 'completed',
          },
          providerId: 'ollama',
          profileId: 'ollama',
          elapsedMs: 50_000,
          appVersion: '0.4.0',
        }),
      );

      expect(duplicate.diagnosticId).toBe(persisted.diagnosticId);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      const byTask = reopened.getRuntimeFailureDiagnostic({ taskId: task.id });
      const byId = reopened.getRuntimeFailureDiagnostic({ diagnosticId: persisted.diagnosticId });
      expect(byTask).toEqual(byId);
      expect(byTask).toMatchObject({
        runtimeKind: 'provider',
        failureStage: 'provider_error',
        category: 'provider_unavailable',
        providerCode: 'http_503',
        taskId: task.id,
        turnId: turn.turnId,
      });
      expect(JSON.stringify(byTask)).not.toContain('private prompt canary');
      expect(
        reopened.getRuntimeFailureDiagnostic({ taskId: task.id, workerOnly: true }),
      ).toBeNull();

      reopened.completeTurn(task.id, turn.turnId, 'failed');
      const newer = reopened.startTurn(task.id, 'second synthetic request');
      const newerDiagnostic = reopened.recordRuntimeFailureDiagnostic(task.id, newer.turnId, {
        ...diagnostic,
        diagnosticId: randomUUID(),
      });
      reopened.completeTurn(task.id, newer.turnId, 'failed');
      const next = reopened.startTurn(task.id, 'third synthetic request');
      expect(reopened.snapshot(task.id).latestFailedTurnId).toBe(newer.turnId);
      expect(
        reopened.getRuntimeFailureDiagnostic({ taskId: task.id, turnId: turn.turnId }),
      ).toEqual(byId);
      expect(
        reopened.getRuntimeFailureDiagnostic({
          taskId: task.id,
          turnId: newer.turnId,
          diagnosticId: newerDiagnostic.diagnosticId,
        }),
      ).toMatchObject({ diagnosticId: newerDiagnostic.diagnosticId });
      expect(
        reopened.getRuntimeFailureDiagnostic({
          taskId: task.id,
          turnId: newer.turnId,
          diagnosticId: persisted.diagnosticId,
        }),
      ).toBeNull();
      const otherTask = reopened.createTask('unrelated diagnostic task');
      expect(
        reopened.getRuntimeFailureDiagnostic({
          taskId: otherTask.id,
          turnId: newer.turnId,
          diagnosticId: newerDiagnostic.diagnosticId,
        }),
      ).toBeNull();
      reopened.completeTurn(task.id, next.turnId, 'failed');
      expect(reopened.snapshot(task.id).latestFailedTurnId).toBe(next.turnId);
      expect(
        reopened.getRuntimeFailureDiagnostic({ taskId: task.id, turnId: next.turnId }),
      ).toBeNull();
      reopened.close();
    });

    it('migrates the v69 CLI diagnostic table to v74 without changing existing JSON', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('diagnostic migration');
      const turn = persistence.startTurn(task.id, 'fail');
      const diagnosticId = randomUUID();
      persistence.recordRuntimeFailureDiagnostic(task.id, turn.turnId, {
        version: 1,
        diagnosticId,
        runtimeKind: 'codex',
        failureStage: 'protocol_error',
        elapsedMs: 12,
        appVersion: '0.4.0',
        cliVersion: 'codex 1.2.3',
        teamMcp: { enabled: false, status: 'not_configured' },
        lastRecognizedNotification: null,
        lastReceivedNotification: null,
        unsupportedNotificationCount: 0,
        stderrObserved: false,
        stderrTruncated: false,
        recordedAt: '2026-08-22T00:00:00.000Z',
      });
      persistence.close();

      const legacy = new Database(path);
      const before = legacy
        .prepare('SELECT diagnostic_json FROM runtime_failure_diagnostics WHERE id = ?')
        .get(diagnosticId) as { diagnostic_json: string };
      legacy.exec(`
        ALTER TABLE runtime_failure_diagnostics
          RENAME TO runtime_failure_diagnostics_v74_current;
        DROP INDEX runtime_failure_diagnostics_task_created_idx;
        CREATE TABLE runtime_failure_diagnostics (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
          runtime_kind TEXT NOT NULL CHECK (runtime_kind IN ('codex', 'claude')),
          failure_stage TEXT NOT NULL CHECK (failure_stage IN (
            'first_event_timeout', 'idle_timeout', 'total_timeout', 'protocol_error',
            'startup_error', 'spawn_error', 'abnormal_exit'
          )),
          diagnostic_json TEXT NOT NULL CHECK (length(CAST(diagnostic_json AS BLOB)) <= 16384),
          created_at TEXT NOT NULL
        );
        INSERT INTO runtime_failure_diagnostics
          SELECT * FROM runtime_failure_diagnostics_v74_current;
        DROP TABLE runtime_failure_diagnostics_v74_current;
        CREATE INDEX runtime_failure_diagnostics_task_created_idx
          ON runtime_failure_diagnostics(task_id, created_at DESC, id DESC);
        DELETE FROM schema_migrations WHERE version = 74;
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getRuntimeFailureDiagnostic({ diagnosticId })).toMatchObject({
        runtimeKind: 'codex',
        diagnosticId,
        taskId: task.id,
        turnId: turn.turnId,
      });
      migrated.close();
      const verified = new Database(path, { readonly: true });
      expect(
        (
          verified
            .prepare('SELECT diagnostic_json FROM runtime_failure_diagnostics WHERE id = ?')
            .get(diagnosticId) as { diagnostic_json: string }
        ).diagnostic_json,
      ).toBe(before.diagnostic_json);
      expect(
        verified.prepare('SELECT checksum FROM schema_migrations WHERE version = 74').get(),
      ).toEqual({ checksum: 'provider-failure-diagnostics-v74' });
      verified.close();
    });

    it('rolls the v74 diagnostic rebuild back when a legacy row violates the new contract', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('diagnostic rollback');
      const turn = persistence.startTurn(task.id, 'fail');
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
        ALTER TABLE runtime_failure_diagnostics
          RENAME TO runtime_failure_diagnostics_v74_current;
        DROP INDEX runtime_failure_diagnostics_task_created_idx;
        CREATE TABLE runtime_failure_diagnostics (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
          runtime_kind TEXT NOT NULL,
          failure_stage TEXT NOT NULL,
          diagnostic_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        DROP TABLE runtime_failure_diagnostics_v74_current;
        CREATE INDEX runtime_failure_diagnostics_task_created_idx
          ON runtime_failure_diagnostics(task_id, created_at DESC, id DESC);
        DELETE FROM schema_migrations WHERE version = 74;
      `);
      legacy
        .prepare(
          `INSERT INTO runtime_failure_diagnostics(
             id, task_id, turn_id, runtime_kind, failure_stage, diagnostic_json, created_at
           ) VALUES (?, ?, ?, 'provider', 'invalid_stage', '{}', ?)`,
        )
        .run(randomUUID(), task.id, turn.turnId, new Date().toISOString());
      legacy.close();

      expect(() => new SqlitePersistenceClient(path)).toThrow();
      const rolledBack = new Database(path, { readonly: true });
      expect(
        rolledBack
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get('runtime_failure_diagnostics'),
      ).toEqual({ name: 'runtime_failure_diagnostics' });
      expect(
        rolledBack
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get('runtime_failure_diagnostics_v69'),
      ).toBeUndefined();
      expect(
        rolledBack.prepare('SELECT version FROM schema_migrations WHERE version = 74').get(),
      ).toBeUndefined();
      rolledBack.close();
    });

    it('tells "never chose" apart from "chose mock", so a real CLI can be adopted once', () => {
      // Issue #50: the app used to start on Mock even with a real CLI installed, and Mock emits
      // plausible-looking code instantly — which reads as the app working rather than as a
      // stand-in. Main adopts an installed CLI on first run, and the only thing that makes that
      // safe is this distinction: a user who deliberately picked Mock must not have it replaced on
      // every launch.
      const { persistence, path } = createPersistence();
      expect(persistence.getStoredRuntime()).toBeNull();
      expect(persistence.getRuntime()).toBe('mock');

      persistence.setRuntime('mock');
      expect(persistence.getStoredRuntime()).toBe('mock');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getStoredRuntime()).toBe('mock');
      reopened.close();
    });

    it('defaults to mock and persists the selected runtime across restart', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getRuntime()).toBe('mock');
      expect(persistence.getModel()).toBe('auto');
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getRuntime()).toBe('codex');
      expect(reopened.getModel()).toBe('gpt-5.6-terra');
      reopened.close();
    });

    it('migrates a retired Claude model only when its replacement exists in the latest catalog', () => {
      // issue #7: `opus` was the catalog id for the top Claude tier, but on CLI 2.1.218 that
      // alias resolves to claude-opus-4-8, so the catalog pins claude-opus-5 explicitly. A
      // preference stored before that change has to follow — ipc.ts's unknown-model fallback only
      // fixes what the picker displays, while startTurn reads getModel() straight through.
      const { persistence, path } = createPersistence();
      persistence.setRuntime('claude');
      persistence.setModel('opus');
      expect(persistence.getModel()).toBe('opus');
      persistence.reconcileBuiltinModelCatalog('claude', ['auto']);
      expect(persistence.getModel()).toBe('opus');
      persistence.reconcileBuiltinModelCatalog('claude', ['auto', 'claude-opus-5']);
      expect(persistence.getModel()).toBe('claude-opus-5');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getModel()).toBe('claude-opus-5');
      const task = reopened.createTask();
      expect(reopened.startTurn(task.id, 'run on the top tier')).toMatchObject({
        runtimeKind: 'claude',
        model: 'claude-opus-5',
      });
      reopened.close();
    });

    it('atomically normalizes global and Task Codex selections and reports the reason once', () => {
      const { persistence } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.3-codex');
      const retiredTask = persistence.createTask('retired');
      const vanishedTask = persistence.createTask('vanished');
      persistence.setTaskModelSelection(
        retiredTask.id,
        modelSelectionForRuntime('codex', 'gpt-5.3-codex'),
      );
      persistence.setTaskModelSelection(
        vanishedTask.id,
        modelSelectionForRuntime('codex', 'removed-without-replacement'),
      );

      persistence.reconcileBuiltinModelCatalog('codex', ['auto']);
      expect(persistence.getModel()).toBe('gpt-5.3-codex');
      expect(persistence.getTaskModelSelection(vanishedTask.id)).toEqual(
        modelSelectionForRuntime('codex', 'removed-without-replacement'),
      );

      persistence.reconcileBuiltinModelCatalog('codex', ['auto', 'gpt-5.4']);

      expect(persistence.getModel()).toBe('gpt-5.4');
      expect(persistence.getTaskModelSelection(retiredTask.id)).toEqual(
        modelSelectionForRuntime('codex', 'gpt-5.4'),
      );
      expect(persistence.getTaskLeader(retiredTask.id).modelSelection).toEqual(
        modelSelectionForRuntime('codex', 'gpt-5.4'),
      );
      expect(persistence.getTaskModelSelection(vanishedTask.id)).toEqual(
        modelSelectionForRuntime('codex', 'auto'),
      );
      expect(persistence.startTurn(retiredTask.id, 'use normalized model')).toMatchObject({
        runtimeKind: 'codex',
        model: 'gpt-5.4',
      });
      expect(persistence.takeModelFallbackNotice()).toEqual({
        changes: [{ runtimeKind: 'codex', migratedCount: 2, resetCount: 1 }],
      });
      expect(persistence.takeModelFallbackNotice()).toBeNull();
      persistence.close();
    });

    it('leaves a Codex model named like a retired Claude id alone', () => {
      // The settings row is shared between Codex and mock, so the remap has to be kind-scoped.
      const { persistence } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('opus');
      expect(persistence.getModel()).toBe('opus');
      persistence.close();
    });

    it('defaults to medium and persists the selected Claude effort across restart', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getEffort()).toBe('medium');
      persistence.setEffort('high');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getEffort()).toBe('high');
      reopened.close();
    });

    it('keeps the Codex effort under its own key so the two providers do not clobber each other', () => {
      // issue #6: Claude's effort is a fixed enum, Codex's is per-model and includes values Claude
      // has never heard of (and vice versa: `ultracode`). Sharing one key would mean switching
      // Runtime silently rewrote the other provider's preference into a value it cannot use.
      const { persistence, path } = createPersistence();
      expect(persistence.getCodexEffort()).toBe('');
      persistence.setEffort('xhigh');
      persistence.setCodexEffort('ultra');
      expect(persistence.getEffort()).toBe('xhigh');
      expect(persistence.getCodexEffort()).toBe('ultra');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getEffort()).toBe('xhigh');
      expect(reopened.getCodexEffort()).toBe('ultra');
      // Deliberately not validated against a fixed enum here — the authority is the CLI's
      // per-model cache, and the settings read clamps. But a value that could not be a level id at
      // all is treated as absent rather than handed to the CLI.
      reopened.setCodexEffort('not a level');
      expect(reopened.getCodexEffort()).toBe('');
      reopened.close();
    });

    it('persists bounded update health and clears consecutive failures after success', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getUpdateHealth()).toEqual({
        successfulChecks: 0,
        failedChecks: 0,
        consecutiveFailures: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCategory: null,
      });
      persistence.recordUpdateCheckFailure('2026-08-12T01:00:00.000Z', 'decryption');
      persistence.recordUpdateCheckFailure('2026-08-12T02:00:00.000Z', 'network');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getUpdateHealth()).toMatchObject({
        failedChecks: 2,
        consecutiveFailures: 2,
        lastErrorCategory: 'network',
      });
      expect(reopened.recordUpdateCheckSuccess('2026-08-12T03:00:00.000Z')).toMatchObject({
        successfulChecks: 1,
        failedChecks: 2,
        consecutiveFailures: 0,
        lastErrorCategory: null,
      });
      reopened.close();
    });

    it('keeps the Claude effort setting independent of the active Runtime kind (unlike model)', () => {
      const { persistence } = createPersistence();
      persistence.setEffort('xhigh');
      persistence.setRuntime('codex');
      expect(persistence.getEffort()).toBe('xhigh');
      persistence.setRuntime('claude');
      expect(persistence.getEffort()).toBe('xhigh');
      persistence.close();
    });

    it('defaults Team model Web research off and persists an explicit choice across restart', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getTeamModelResearchBeforeHiring()).toBe(false);
      persistence.setTeamModelResearchBeforeHiring(true);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamModelResearchBeforeHiring()).toBe(true);
      reopened.setTeamModelResearchBeforeHiring(false);
      expect(reopened.getTeamModelResearchBeforeHiring()).toBe(false);

      reopened.close();
    });

    it('persists trimmed Team model-selection guidance across restart', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getTeamModelSelectionGuidance()).toBe('');
      persistence.setTeamModelSelectionGuidance(
        '  APIを使う前に確認する。ClaudeはClaude CLIを優先する。  ',
      );
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamModelSelectionGuidance()).toBe(
        'APIを使う前に確認する。ClaudeはClaude CLIを優先する。',
      );
      reopened.close();
    });

    it('persists the Team usage mode, reading unset and broken values as explicit', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getTeamUsageMode()).toBe('explicit');
      expect(persistence.setTeamUsageMode('proactive')).toBe('proactive');
      expect(() => persistence.setTeamUsageMode('always' as never)).toThrow();
      expect(persistence.getTeamUsageMode()).toBe('proactive');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamUsageMode()).toBe('proactive');
      reopened.setTeamUsageMode('auto');
      expect(reopened.getTeamUsageMode()).toBe('auto');
      reopened.close();

      for (const broken of ['', 'AUTO', '"auto"', 'always']) {
        const db = new Database(path);
        db.prepare("UPDATE settings SET value = ? WHERE key = 'team.usage-mode'").run(broken);
        db.close();
        const corrupted = new SqlitePersistenceClient(path);
        expect(corrupted.getTeamUsageMode(), broken).toBe('explicit');
        corrupted.close();
      }
    });

    describe('Team usage mode on a Turn the user did not ask Team for', () => {
      const teamSkillCount = (prepared: { fragments: readonly { id: string }[] }) =>
        prepared.fragments.filter(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID).length;
      const offerFragments = (prepared: {
        fragments: readonly { id: string; content: string }[];
      }) => prepared.fragments.filter(({ id }) => id.startsWith(TEAM_USAGE_OFFER_FRAGMENT_PREFIX));

      it.each(['チーム作ってみて', '調査役と実装役を一人ずつ用意できる？', 'このファイルを直して'])(
        'lets the Leader interpret the request without manually selected Skills: %s',
        (text) => {
          const { persistence } = createPersistence();
          const offer = vi.fn(() => true);
          persistence.setTeamUsageOfferProvider(offer);
          const task = persistence.createTask('explicit');
          const started = persistence.startTurn(task.id, text);
          expect(started.skills).toEqual([]);
          expect(started.teamTurn).toBe(true);
          expect(started.teamUsageOffer).toBe('explicit');
          const prepared = persistence.prepareContext(task.id, started.turnId);
          expect(teamSkillCount(prepared)).toBe(1);
          expect(offerFragments(prepared).map(({ content }) => content)).toEqual([
            teamUsageGuidance('explicit'),
          ]);
          expect(offer).toHaveBeenCalledWith(expect.objectContaining({ requestedOnly: true }));
          persistence.close();
        },
      );

      it.each(['auto', 'proactive'] as const)(
        'offers the Team Skill and the %s guidance once, sealed with the Turn',
        (mode) => {
          const { persistence } = createPersistence();
          const offer = vi.fn(() => true);
          persistence.setTeamUsageOfferProvider(offer);
          persistence.setTeamUsageMode(mode);
          const task = persistence.createTask(mode);
          const started = persistence.startTurn(task.id, '認証まわりを直してテストも足して');
          expect(started.teamTurn).toBe(true);
          expect(started.teamUsageOffer).toBe(mode);
          // The Task lets Main read the Workspace answer it checked before the Turn (issue #1241).
          expect(offer).toHaveBeenCalledWith({
            taskId: task.id,
            runtimeKind: started.runtimeKind,
            modelSelection: started.modelSelection,
          });
          const prepared = persistence.prepareContext(task.id, started.turnId);
          expect(teamSkillCount(prepared)).toBe(1);
          expect(offerFragments(prepared)).toEqual([
            expect.objectContaining({
              id: teamUsageOfferFragmentId(mode),
              content: teamUsageGuidance(mode),
            }),
          ]);
          // The guidance is read right after the Skill it qualifies.
          const ids = prepared.fragments.map(({ id }) => id);
          expect(ids.indexOf(teamUsageOfferFragmentId(mode))).toBe(
            ids.indexOf(BUILTIN_TEAM_SKILL_FRAGMENT_ID) + 1,
          );
          expect(persistence.prepareContext(task.id, started.turnId)).toEqual(prepared);
          persistence.close();
        },
      );

      it('gives the two levels different guidance', () => {
        expect(teamUsageGuidance('auto')).not.toBe(teamUsageGuidance('proactive'));
        expect(teamUsageOfferFragmentId('auto')).not.toBe(teamUsageOfferFragmentId('proactive'));
        expect(teamUsageGuidance('auto')).toContain('新しい発言を受け取るたびに');
        expect(teamUsageGuidance('proactive')).toContain('積極的に');
      });

      it('lets the Leader answer Team requests when unsolicited delegation is unavailable', () => {
        const { persistence } = createPersistence();
        try {
          persistence.setTeamUsageMode('proactive');
          persistence.setTeamUsageOfferProvider(({ requestedOnly }) => requestedOnly === true);
          const task = persistence.createTask('no Git workspace');
          const started = persistence.startTurn(task.id, '今ここにはどんな担当者がいる？');
          expect(started.teamUsageOffer).toBe('explicit');
          expect(teamSkillCount(persistence.prepareContext(task.id, started.turnId))).toBe(1);
        } finally {
          persistence.close();
        }
      });

      it('leaves the Turn ordinary when Main says this runtime cannot carry Team', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageMode('proactive');
        const task = persistence.createTask('not offered');
        // No provider wired at all: nothing is offered.
        const unwired = persistence.startTurn(task.id, '画面を作り直して');
        expect(unwired.teamTurn).toBe(false);
        persistence.completeTurn(task.id, unwired.turnId, 'failed');
        persistence.setTeamUsageOfferProvider(() => false);
        const refused = persistence.startTurn(task.id, '画面を作り直して');
        expect(refused.teamTurn).toBe(false);
        expect(refused).not.toHaveProperty('teamUsageOffer');
        const prepared = persistence.prepareContext(task.id, refused.turnId);
        expect(teamSkillCount(prepared)).toBe(0);
        expect(offerFragments(prepared)).toEqual([]);
        persistence.close();
      });

      it('honors explicit Team requests in auto mode without marking them as optional offers', () => {
        const { persistence } = createPersistence();
        const offer = vi.fn(() => true);
        persistence.setTeamUsageOfferProvider(offer);
        persistence.setTeamUsageMode('auto');
        const task = persistence.createTask('asked');
        const started = persistence.startTurn(task.id, 'チームで進めて');
        expect(started.teamTurn).toBe(true);
        expect(started).not.toHaveProperty('teamUsageOffer');
        expect(offer).not.toHaveBeenCalled();
        const prepared = persistence.prepareContext(task.id, started.turnId);
        expect(
          prepared.fragments.some(({ content }) => content.includes('今回の明示的な指示を優先')),
        ).toBe(true);
        expect(teamSkillCount(prepared)).toBe(1);
        expect(offerFragments(prepared)).toEqual([]);
        persistence.close();
      });

      it('does not let a bare go-ahead after an offered Turn become an asked-for Team', () => {
        const { persistence } = createPersistence();
        let available = true;
        persistence.setTeamUsageOfferProvider(() => available);
        persistence.setTeamUsageMode('auto');
        const task = persistence.createTask('go-ahead');
        const offered = persistence.startTurn(task.id, '調べてから直して');
        expect(offered.teamUsageOffer).toBe('auto');
        persistence.completeTurn(task.id, offered.turnId, 'failed');

        // Still offered (not asked for) while the setting allows it…
        const next = persistence.startTurn(task.id, '続けて');
        expect(next.teamTurn).toBe(true);
        expect(next.teamUsageOffer).toBe('auto');
        persistence.completeTurn(task.id, next.turnId, 'failed');

        // …and an ordinary Turn once it cannot be offered, instead of a required Team.
        available = false;
        const blocked = persistence.startTurn(task.id, '続けて');
        expect(blocked.teamTurn).toBe(false);
        expect(
          persistence
            .prepareContext(task.id, blocked.turnId)
            .fragments.some(({ content }) => content.includes('自発的な分担の条件を満たさない')),
        ).toBe(true);
        persistence.completeTurn(task.id, blocked.turnId, 'failed');

        // A go-ahead after a Team the user did ask for still continues that Team.
        const asked = persistence.startTurn(task.id, 'チームで進めて');
        expect(asked).not.toHaveProperty('teamUsageOffer');
        persistence.completeTurn(task.id, asked.turnId, 'failed');
        const continued = persistence.startTurn(task.id, '続けて');
        expect(continued.teamTurn).toBe(true);
        expect(continued).not.toHaveProperty('teamUsageOffer');
        persistence.close();
      });

      it('resumes a Team Turn that failed before hiring as Team, and an ordinary one as it was', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageOfferProvider(() => true);
        persistence.setTeamUsageMode('auto');
        const asked = persistence.createTask('asked, then failed');
        const team = persistence.startTurn(asked.id, 'チームで進めて');
        persistence.completeTurn(asked.id, team.turnId, 'failed');
        // A resumed Turn can fail as well, and is resumed the same way.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const resumed = persistence.startTurn(asked.id, RESUME_TURN_REQUEST);
          expect(resumed.teamTurn).toBe(true);
          expect(resumed.teamUsageOffer).toBeUndefined();
          persistence.completeTurn(asked.id, resumed.turnId, 'failed');
        }

        const ordinary = persistence.createTask('ordinary, then failed');
        const offered = persistence.startTurn(ordinary.id, '画面を作り直して');
        persistence.completeTurn(ordinary.id, offered.turnId, 'failed');
        const stillOffered = persistence.startTurn(ordinary.id, RESUME_TURN_REQUEST);
        expect(stillOffered.teamUsageOffer).toBe('auto');
        persistence.completeTurn(ordinary.id, stillOffered.turnId, 'failed');
        persistence.setTeamUsageOfferProvider(() => false);
        expect(persistence.startTurn(ordinary.id, RESUME_TURN_REQUEST).teamTurn).toBe(false);
        persistence.close();
      });

      it('reads the setting when each Turn starts, so a change applies from the next Turn', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageOfferProvider(() => true);
        const task = persistence.createTask('next turn');
        const before = persistence.startTurn(task.id, '画面を作り直して');
        expect(before.teamUsageOffer).toBe('explicit');
        persistence.setTeamUsageMode('proactive');
        // The running Turn's seal does not change.
        expect(offerFragments(persistence.prepareContext(task.id, before.turnId))[0]?.id).toBe(
          teamUsageOfferFragmentId('explicit'),
        );
        persistence.completeTurn(task.id, before.turnId, 'failed');
        const after = persistence.startTurn(task.id, '画面を作り直して');
        expect(after.teamUsageOffer).toBe('proactive');
        persistence.completeTurn(task.id, after.turnId, 'failed');
        persistence.setTeamUsageMode('explicit');
        expect(persistence.startTurn(task.id, '画面を作り直して').teamUsageOffer).toBe('explicit');
        persistence.close();
      });

      it('leaves the Turn ordinary when asking Main whether Team can be offered throws', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageMode('auto');
        persistence.setTeamUsageOfferProvider(() => {
          throw new Error('offer check failed');
        });
        const task = persistence.createTask('offer throws');
        const started = persistence.startTurn(task.id, '画面を作り直して');
        expect(started.teamTurn).toBe(false);
        expect(started).not.toHaveProperty('teamUsageOffer');
        const prepared = persistence.prepareContext(task.id, started.turnId);
        expect(teamSkillCount(prepared)).toBe(0);
        expect(offerFragments(prepared)).toEqual([]);
        persistence.close();
      });

      it.each(['auto', 'proactive'] as const)(
        'never offers Team on a skill-creator Turn at %s',
        (mode) => {
          const { persistence } = createPersistence();
          const offer = vi.fn(() => true);
          persistence.setTeamUsageOfferProvider(offer);
          persistence.setTeamUsageMode(mode);
          const task = persistence.createTask('skill creator');
          const skillCreator = {
            selection: {
              kind: 'chat' as const,
              ref: { source: 'builtin' as const, skillId: 'skill-creator', digest: 'c'.repeat(64) },
            },
            name: 'skill-creator',
            description: 'Create a Skill',
            content: '---\nname: skill-creator\ndescription: Create a Skill\n---\n\nCREATOR_BODY',
            packagePath: '/tmp/sprint-coder-skill-creator',
          };
          const started = persistence.startTurn(task.id, '議事録をまとめるSkillを作って', [
            skillCreator,
          ]);
          expect(started.teamTurn).toBe(false);
          expect(started).not.toHaveProperty('teamUsageOffer');
          expect(offer).not.toHaveBeenCalled();
          const prepared = persistence.prepareContext(task.id, started.turnId);
          expect(teamSkillCount(prepared)).toBe(0);
          expect(offerFragments(prepared)).toEqual([]);
          persistence.close();
        },
      );

      it.each(['full_fork', 'summary', 'none', 'selected_items'] as const)(
        'drops the guidance from a %s Worker hired on an offered Leader Turn',
        (policy) => {
          const { persistence } = createPersistence();
          persistence.setTeamUsageOfferProvider(() => true);
          persistence.setTeamUsageMode('proactive');
          const task = persistence.createTask(`offered ${policy} worker`);
          const root = persistence.startTurn(task.id, '認証まわりを直してテストも足して');
          expect(root.teamUsageOffer).toBe('proactive');
          const team = persistence.promoteTaskToTeam(task.id);
          const leader = persistence.getTaskLeader(task.id);
          persistence.transitionTeamState(team.id, 'forming');
          persistence.transitionTeamState(team.id, 'active');
          const worker = persistence.registerTeamWorker({
            teamId: team.id,
            role: 'implementer',
            objective: 'inherit the Leader context',
            parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
            contextInheritancePolicy: policy,
          });
          const execution = persistence.createTeamExecution({
            teamId: team.id,
            assigneeAgentId: worker.id,
            createdByAgentId: leader.id,
            instruction: 'implement',
            now: '2026-11-13T00:00:00.000Z',
            contextOwner: { type: 'turn', id: root.turnId },
          });

          // The Leader keeps the guidance, and the cloned seal stays a faithful copy of the root.
          const leaderContext = persistence.prepareContext(task.id, root.turnId);
          expect(offerFragments(leaderContext)).toHaveLength(1);
          const sealed = persistence.prepareTeamExecutionContext(task.id, execution.id);
          expect(sealed.fragments).toEqual(leaderContext.fragments);
          expect(persistence.getContextSealManifest('team_execution', execution.id)).toMatchObject({
            sealedDigest: persistence.getContextSealManifest('turn', root.turnId).sealedDigest,
          });

          // What either Worker runtime actually receives.
          const received = applyWorkerContextInheritance(worker, sealed);
          expect(offerFragments(received)).toEqual([]);
          expect(
            received.fragments.some(({ content }) => content.includes('# Team の使い方')),
          ).toBe(false);
          // The built-in Team Skill still reaches a full fork, as it always has.
          expect(teamSkillCount(received)).toBe(policy === 'full_fork' ? 1 : 0);
          if (policy === 'full_fork')
            expect(received.fragments).toEqual(
              leaderContext.fragments
                .filter(({ id }) => !id.startsWith(TEAM_USAGE_OFFER_FRAGMENT_PREFIX))
                .map(asWorkerFragment),
            );
          persistence.close();
        },
      );

      it('reconsiders each ordinary message in auto mode even after the Leader hired a Worker', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageOfferProvider(() => true);
        persistence.setTeamUsageMode('auto');
        const task = persistence.createTask('offered then hired');
        const offered = persistence.startTurn(task.id, '認証まわりを直してテストも足して');
        expect(offered.teamUsageOffer).toBe('auto');
        // The Leader decided to hire on the offered Turn.
        const team = persistence.promoteTaskToTeam(task.id);
        persistence.transitionTeamState(team.id, 'forming');
        persistence.transitionTeamState(team.id, 'active');
        persistence.registerTeamWorker({
          teamId: team.id,
          role: 'implementer',
          objective: 'fix auth',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'summary',
        });
        persistence.completeTurn(task.id, offered.turnId, 'failed');

        const expectRequested = (text: string) => {
          const started = persistence.startTurn(task.id, text);
          expect(started.teamTurn, text).toBe(true);
          expect(started, text).not.toHaveProperty('teamUsageOffer');
          const prepared = persistence.prepareContext(task.id, started.turnId);
          expect(teamSkillCount(prepared), text).toBe(1);
          expect(offerFragments(prepared), text).toEqual([]);
          persistence.completeTurn(task.id, started.turnId, 'failed');
        };
        for (const text of ['続けて', 'ありがとう', '実装と検証を進めて']) {
          const next = persistence.startTurn(task.id, text);
          expect(next.teamUsageOffer, text).toBe('auto');
          expect(
            offerFragments(persistence.prepareContext(task.id, next.turnId)).map(
              ({ content }) => content,
            ),
          ).toEqual([teamUsageGuidance('auto')]);
          persistence.completeTurn(task.id, next.turnId, 'failed');
        }
        expectRequested('チームで進めて');
        // Turning the setting back does not drop the Team the Leader already runs.
        persistence.setTeamUsageMode('explicit');
        expectRequested('続けて');
        expectRequested('いまどこまで進んでいますか？');
        persistence.close();
      });

      it('treats a follow-up to Team members after an offered Turn by whether a Team exists', () => {
        const { persistence } = createPersistence();
        persistence.setTeamUsageOfferProvider(() => true);
        persistence.setTeamUsageMode('auto');
        const followup = '担当に挨拶して';
        expect(isExistingTeamFollowupInput(followup)).toBe(true);
        expect(isTeamScenarioInput(followup)).toBe(false);
        const task = persistence.createTask('member follow-up');
        const offered = persistence.startTurn(task.id, '画面を作り直して');
        expect(offered.teamUsageOffer).toBe('auto');
        persistence.completeTurn(task.id, offered.turnId, 'failed');

        // No Team was formed: the offered Turn does not count as a Team the user asked for.
        const withoutTeam = persistence.startTurn(task.id, followup);
        expect(withoutTeam.teamTurn).toBe(true);
        expect(withoutTeam.teamUsageOffer).toBe('auto');
        persistence.completeTurn(task.id, withoutTeam.turnId, 'failed');

        // With a Team record for the Task, the same words address that Team, as before.
        persistence.promoteTaskToTeam(task.id);
        const withTeam = persistence.startTurn(task.id, followup);
        expect(withTeam.teamTurn).toBe(true);
        expect(withTeam).not.toHaveProperty('teamUsageOffer');
        persistence.close();
      });
    });

    it('persists the Sprint Coder pre-prompt and seals it before conversation history', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getSprintCoderPrePrompt()).toBe('');
      persistence.setSprintCoderPrePrompt('  既存設計を確認してから実装する。  ');
      const task = persistence.createTask('pre-prompt task');
      const selectedSkill = {
        selection: {
          kind: 'chat' as const,
          ref: { source: 'builtin' as const, skillId: 'test-product', digest: 'b'.repeat(64) },
        },
        name: 'Test Product',
        description: 'Product test',
        content: '---\nname: test-product\ndescription: Product test\n---\n\nPRODUCT_SKILL_BODY',
        packagePath: '/tmp/sprint-coder-test-product',
      };
      const started = persistence.startTurn(task.id, '実装して', [selectedSkill]);
      const prepared = persistence.prepareContext(task.id, started.turnId);

      expect(prepared.fragments[0]?.content).toContain('Sprint Coder上で動作');
      expect(prepared.fragments[1]).toMatchObject({
        source: 'system',
        trust: 'system',
      });
      expect(prepared.fragments[1]?.content).toContain('<sprint-coder-pre-prompt>');
      expect(prepared.fragments[1]?.content).toContain('既存設計を確認してから実装する。');
      expect(prepared.fragments[2]?.content).toBe('実装して');
      expect(prepared.fragments[3]).toMatchObject({
        source: 'skill',
        content: selectedSkill.content,
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getSprintCoderPrePrompt()).toBe('既存設計を確認してから実装する。');
      reopened.close();
    });

    describe('assistant reply preferences', () => {
      const changed = {
        tone: 'crisp',
        length: 'detailed',
        depth: 'beginner',
        language: 'en',
        confirm: 'proceed',
        callName: '  山田さん  ',
        emoji: true,
        suggestNextSteps: false,
        planFirst: true,
      } as const;
      const preferenceFragments = <T extends { id: string }>(fragments: readonly T[]) =>
        fragments.filter(({ id }) => id.startsWith('settings:assistant-preferences:'));

      it('adds nothing to the context while the preferences were never saved', () => {
        const { persistence } = createPersistence();
        expect(persistence.getAssistantPreferences()).toEqual({
          configured: false,
          preferences: DEFAULT_ASSISTANT_PREFERENCES,
        });
        const task = persistence.createTask('unset preferences');
        const started = persistence.startTurn(task.id, '実装して');
        const before = persistence.prepareContext(task.id, started.turnId);
        expect(preferenceFragments(before.fragments)).toEqual([]);
        expect(before.fragments.map(({ content }) => content)).toEqual([
          before.fragments[0]?.content,
          '実装して',
        ]);
        persistence.close();
      });

      it('seals one system fragment after the pre-prompt and survives a restart', () => {
        const { persistence, path } = createPersistence();
        persistence.setSprintCoderPrePrompt('既存設計を確認してから実装する。');
        expect(persistence.setAssistantPreferences(DEFAULT_ASSISTANT_PREFERENCES)).toEqual({
          configured: true,
          preferences: DEFAULT_ASSISTANT_PREFERENCES,
        });
        const task = persistence.createTask('saved preferences');
        const started = persistence.startTurn(task.id, '実装して');
        const prepared = persistence.prepareContext(task.id, started.turnId);
        const content = assistantPreferencesPromptContent(DEFAULT_ASSISTANT_PREFERENCES);

        expect(prepared.fragments[1]?.content).toContain('<sprint-coder-pre-prompt>');
        expect(prepared.fragments[2]).toMatchObject({
          id: `settings:assistant-preferences:${createHash('sha256').update(content).digest('hex')}`,
          source: 'system',
          trust: 'system',
          content,
        });
        expect(prepared.fragments[3]?.content).toBe('実装して');
        expect(preferenceFragments(prepared.fragments)).toHaveLength(1);
        persistence.close();

        const reopened = new SqlitePersistenceClient(path);
        expect(reopened.getAssistantPreferences()).toEqual({
          configured: true,
          preferences: DEFAULT_ASSISTANT_PREFERENCES,
        });
        reopened.close();
      });

      it('changes the fragment id when a value changes and reaches the Team Leader turn', () => {
        const { persistence } = createPersistence();
        persistence.setAssistantPreferences(DEFAULT_ASSISTANT_PREFERENCES);
        const task = persistence.createTask('changed preferences');
        const first = persistence.startTurn(task.id, '一つ目');
        const firstIds = preferenceFragments(
          persistence.prepareContext(task.id, first.turnId).fragments,
        ).map(({ id }) => id);
        persistence.cancelTurn(task.id, first.turnId);

        persistence.setAssistantPreferences({ ...DEFAULT_ASSISTANT_PREFERENCES, tone: 'casual' });
        const teamTurn = persistence.startTurn(task.id, 'Teamで二人に分担して');
        expect(teamTurn.teamTurn).toBe(true);
        const teamFragments = persistence.prepareContext(task.id, teamTurn.turnId).fragments;
        const teamIds = preferenceFragments(teamFragments).map(({ id }) => id);
        expect(teamIds).toHaveLength(1);
        expect(teamIds[0]).not.toBe(firstIds[0]);
        expect(teamFragments.some(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID)).toBe(true);
        persistence.close();
      });

      it('keeps the preferences out of a Worker execution context', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask('worker context');
        const prior = persistence.startTurn(task.id, 'Worker に渡す前の会話');
        persistence.cancelTurn(task.id, prior.turnId);
        const team = persistence.promoteTaskToTeam(task.id);
        const leader = persistence.getTaskLeader(task.id);
        persistence.transitionTeamState(team.id, 'forming');
        const worker = persistence.registerTeamWorker({
          teamId: team.id,
          role: 'worker',
          objective: 'report to the Leader',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'none',
        });
        persistence.setAssistantPreferences(changed);
        const execution = persistence.createTeamExecution({
          teamId: team.id,
          assigneeAgentId: worker.id,
          createdByAgentId: leader.id,
          instruction: 'work',
          now: '2026-11-13T00:00:00.000Z',
        });
        const prepared = persistence.prepareTeamExecutionContext(task.id, execution.id);
        expect(
          prepared.fragments.some(({ content }) =>
            content.includes('<sprint-coder-assistant-preferences>'),
          ),
        ).toBe(false);
        persistence.close();
      });

      it.each(['full_fork', 'summary', 'none', 'selected_items'] as const)(
        'drops the preferences from a %s Worker forked from a configured Leader Turn',
        (policy) => {
          const { persistence } = createPersistence();
          persistence.setSprintCoderPrePrompt('既存設計を確認してから実装する。');
          persistence.setAssistantPreferences(changed);
          const task = persistence.createTask(`forked ${policy} worker`);
          const root = persistence.startTurn(task.id, 'チームで実装して');
          const team = persistence.promoteTaskToTeam(task.id);
          const leader = persistence.getTaskLeader(task.id);
          persistence.transitionTeamState(team.id, 'forming');
          persistence.transitionTeamState(team.id, 'active');
          const worker = persistence.registerTeamWorker({
            teamId: team.id,
            role: 'implementer',
            objective: 'inherit the Leader context',
            parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
            contextInheritancePolicy: policy,
          });
          const execution = persistence.createTeamExecution({
            teamId: team.id,
            assigneeAgentId: worker.id,
            createdByAgentId: leader.id,
            instruction: 'implement',
            now: '2026-11-13T00:00:00.000Z',
            contextOwner: { type: 'turn', id: root.turnId },
          });

          // The Leader keeps the fragment, and the cloned seal stays a faithful copy of the root.
          const leaderContext = persistence.prepareContext(task.id, root.turnId);
          expect(preferenceFragments(leaderContext.fragments)).toHaveLength(1);
          const sealed = persistence.prepareTeamExecutionContext(task.id, execution.id);
          expect(sealed.fragments).toEqual(leaderContext.fragments);
          expect(persistence.getContextSealManifest('team_execution', execution.id)).toMatchObject({
            sealedDigest: persistence.getContextSealManifest('turn', root.turnId).sealedDigest,
          });

          // What either Worker runtime actually receives.
          const received = applyWorkerContextInheritance(worker, sealed);
          expect(preferenceFragments(received.fragments)).toEqual([]);
          expect(
            received.fragments.some(({ content }) =>
              content.includes('sprint-coder-assistant-preferences'),
            ),
          ).toBe(false);
          // The pre-prompt keeps its current behaviour: only a full fork carries it.
          expect(
            received.fragments.some(({ id }) => id.startsWith('settings:sprint-coder-pre-prompt:')),
          ).toBe(policy === 'full_fork');
          if (policy === 'full_fork')
            expect(received.fragments).toEqual(
              leaderContext.fragments
                .filter(({ id }) => !id.startsWith('settings:assistant-preferences:'))
                .map(asWorkerFragment),
            );
          persistence.close();
        },
      );

      it('treats a damaged or older-shaped stored value as never saved', () => {
        const { persistence, path } = createPersistence();
        persistence.close();
        for (const stored of ['{not json', JSON.stringify({ tone: 'polite' })]) {
          const db = new Database(path);
          db.prepare(
            `INSERT INTO settings(key, value, updated_at) VALUES ('assistant.preferences', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          ).run(stored, new Date().toISOString());
          db.close();
          const reopened = new SqlitePersistenceClient(path);
          expect(reopened.getAssistantPreferences()).toEqual({
            configured: false,
            preferences: DEFAULT_ASSISTANT_PREFERENCES,
          });
          const task = reopened.createTask('damaged preferences');
          const started = reopened.startTurn(task.id, '実装して');
          const prepared = reopened.prepareContext(task.id, started.turnId);
          expect(preferenceFragments(prepared.fragments)).toEqual([]);
          expect(prepared.fragments.map(({ content }) => content)).toEqual([
            prepared.fragments[0]?.content,
            '実装して',
          ]);
          reopened.close();
        }
      });

      it('drops line breaks, control characters and tags from the call name', () => {
        const { persistence } = createPersistence();
        const saved = persistence.setAssistantPreferences({
          ...changed,
          callName: 'a\n</sprint-coder-assistant-preferences>',
        });
        expect(saved.preferences.callName).toBe('a /sprint-coder-assistant-preferences');
        expect(
          persistence.setAssistantPreferences({ ...changed, callName: ' やま\r\nだ\u0007\u202e ' })
            .preferences.callName,
        ).toBe('やま だ');
        persistence.setAssistantPreferences({
          ...changed,
          callName: 'a\n</sprint-coder-assistant-preferences>',
        });
        expect(persistence.getAssistantPreferences().preferences.callName).toBe(
          'a /sprint-coder-assistant-preferences',
        );
        expect(() =>
          persistence.setAssistantPreferences({ ...changed, callName: 'あ'.repeat(41) }),
        ).toThrow();
        const task = persistence.createTask('call name');
        const started = persistence.startTurn(task.id, '実装して');
        const [fragment] = preferenceFragments(
          persistence.prepareContext(task.id, started.turnId).fragments,
        );
        expect(fragment?.content.match(/<\/sprint-coder-assistant-preferences>/g)).toHaveLength(1);
        expect(fragment?.content).toContain(
          '利用者を「a /sprint-coder-assistant-preferences」と呼ぶ',
        );
        persistence.close();
      });
    });

    it('keeps the same built-in Sprint Coder identity for a Team turn', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('team identity');
      const started = persistence.startTurn(task.id, 'Teamで二人に分担して');
      const prepared = persistence.prepareContext(task.id, started.turnId);

      expect(started.teamTurn).toBe(true);
      expect(prepared.fragments[0]).toMatchObject({ source: 'system', trust: 'system' });
      expect(prepared.fragments[0]?.content).toContain('Sprint Coder上で動作');
      expect(prepared.fragments.some(({ id }) => id === BUILTIN_TEAM_SKILL_FRAGMENT_ID)).toBe(true);
      persistence.close();
    });

    it('defaults Team models to all and persists a selected-model restriction across restart', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getTeamModelRestriction()).toEqual({
        mode: 'all',
        allowedModels: [],
      });
      persistence.setTeamModelRestriction({
        mode: 'selected',
        allowedModels: [
          {
            connectionId: 'builtin:codex-cli',
            providerId: 'openai',
            modelId: 'gpt-5.6-sol',
          },
        ],
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamModelRestriction()).toEqual({
        mode: 'selected',
        allowedModels: [
          {
            connectionId: 'builtin:codex-cli',
            providerId: 'openai',
            modelId: 'gpt-5.6-sol',
          },
        ],
      });
      reopened.close();
    });

    it('applies default Team policy only when a new Team is promoted', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getDefaultTeamPolicy()).toEqual({
        maxAgentDepth: 4,
        maxConcurrentExecutions: 50,
        allowWorkerDirectMessages: true,
        budgetMode: 'bounded',
      });
      persistence.setDefaultTeamPolicy({
        maxAgentDepth: 3,
        maxConcurrentExecutions: 6,
        allowWorkerDirectMessages: false,
        budgetMode: 'unlimited',
      });
      const firstTask = persistence.createTask('first');
      const firstTeam = persistence.promoteTaskToTeam(firstTask.id);
      expect(firstTeam.policy).toEqual({
        maxAgentDepth: 3,
        maxConcurrentExecutions: 6,
        allowWorkerDirectMessages: false,
        budgetMode: 'unlimited',
      });
      persistence.setDefaultTeamPolicy({
        maxAgentDepth: 2,
        maxConcurrentExecutions: 4,
        allowWorkerDirectMessages: true,
        budgetMode: 'bounded',
      });
      expect(persistence.getTeam(firstTeam.id).policy.maxAgentDepth).toBe(3);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getDefaultTeamPolicy().maxAgentDepth).toBe(2);
      const secondTask = reopened.createTask('second');
      expect(reopened.promoteTaskToTeam(secondTask.id).policy.maxAgentDepth).toBe(2);
      reopened.close();
    });

    it('pins the selected runtime and model when a Turn is accepted', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');

      const started = persistence.startTurn(task.id, 'use the selected model');
      persistence.setRuntime('mock');
      persistence.setModel('auto');

      expect(started).toMatchObject({
        runtimeKind: 'codex',
        model: 'gpt-5.6-terra',
      });
      persistence.close();
    });

    it('durably journals Edit Saga state before effects and restores it after restart', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'edit safely');
      const applyRequest = {
        id: 'saga-1',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'edit-operation-1',
        plan: persistedEditPlan('SENSITIVE_PRE_SENTINEL_7F31', 'SENSITIVE_POST_SENTINEL_9A42'),
        createdAt: '2026-07-23T00:00:00.000Z',
      } as const;
      const request = await stageEditSagaRequest(applyRequest, new PersistenceTestArtifacts());
      const prepared = persistence.prepareEditSaga(request);
      const inspection = new Database(path, { readonly: true });
      const stored = inspection
        .prepare('SELECT snapshot_json FROM edit_sagas WHERE id = ?')
        .pluck()
        .get('saga-1') as string;
      inspection.close();
      expect(stored).not.toContain('SENSITIVE_PRE_SENTINEL_7F31');
      expect(stored).not.toContain('SENSITIVE_POST_SENTINEL_9A42');
      expect(stored).not.toContain('preImage');
      expect(stored).not.toContain('postImage');
      for (const databaseFile of [path, `${path}-wal`, `${path}-shm`]) {
        if (!existsSync(databaseFile)) continue;
        const bytes = readFileSync(databaseFile).toString('utf8');
        expect(bytes).not.toContain('SENSITIVE_PRE_SENTINEL_7F31');
        expect(bytes).not.toContain('SENSITIVE_POST_SENTINEL_9A42');
      }
      const applying = persistence.updateEditSaga(prepared.id, prepared.revision, (current) => {
        const { revision: _revision, ...snapshot } = current;
        return {
          ...snapshot,
          state: 'applying',
          steps: current.steps.map((step) => ({ ...step, state: 'effect_pending' as const })),
          updatedAt: '2026-07-23T00:00:01.000Z',
        };
      });
      expect(applying.revision).toBe(1);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listRecoverableEditSagas()).toEqual([
        expect.objectContaining({ id: 'saga-1', state: 'applying', revision: 1 }),
      ]);
      expect(reopened.prepareEditSaga(request)).toMatchObject({ id: 'saga-1', revision: 1 });
      expect(() =>
        reopened.prepareEditSaga({
          ...request,
          planDigest: 'f'.repeat(64),
        }),
      ).toThrow(OperationConflictError);
      reopened.close();
    });

    it('seals a Project root into the Edit Saga and its mutation lease', async () => {
      const { persistence } = createPersistence();
      const rootId = randomUUID();
      const workspaceKey = 'b'.repeat(64);
      const rootIdentityDigest = 'a'.repeat(64);
      const project = persistence.createProject({
        name: 'root-bound edits',
        folders: [
          {
            id: rootId,
            path: '/workspace',
            canonicalPath: '/workspace',
            label: 'workspace',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('project edit', false, project.id);
      const turn = persistence.startTurn(task.id, 'edit the Project root');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest({
          id: 'project-root-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'project-root-operation',
          plan: persistedEditPlan(),
          mutationBinding: {
            rootId,
            workspacePath: '/workspace',
            workspaceKey,
            rootIdentityDigest,
          },
          createdAt: '2026-07-23T00:00:00.000Z',
        }),
      );
      const guard = new SqliteEditSagaLeaseGuard(
        persistence,
        'project-root-executor',
        () => new Date('2026-07-23T00:00:01.000Z'),
      );
      const lease = await guard.acquire(saga, 'forward');
      const token = guard.current(lease, saga);

      expect(saga).toMatchObject({ rootId, workspaceKey, rootIdentityDigest });
      expect(token).toMatchObject({ rootId, workspaceKey, rootIdentityDigest });
      expect(persistence.getMutationWorkspacePath(task.id, turn.turnId, rootId)).toBe('/workspace');
      expect(
        persistence.prepareNativeMutationIntent(
          persistedNativeIntentSeed(saga, token),
          token,
          '2026-07-23T00:00:01.000Z',
        ),
      ).toMatchObject({ sagaId: saga.id, state: 'planned' });
      persistence.releaseMutationLease(token, '2026-07-23T00:00:02.000Z');
      await guard.stop(lease, saga);
      persistence.close();
    });

    it('quarantines both the owner and other Tasks sharing a Project root after policy revocation', async () => {
      const { persistence } = createPersistence();
      const rootId = randomUUID();
      const workspaceKey = 'b'.repeat(64);
      const rootIdentityDigest = 'a'.repeat(64);
      const project = persistence.createProject({
        name: 'quarantine',
        folders: [
          {
            id: rootId,
            path: '/workspace',
            canonicalPath: '/workspace',
            label: 'workspace',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('owner', false, project.id);
      const sibling = persistence.createTask('sibling', false, project.id);
      const turn = persistence.startTurn(task.id, 'edit');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest({
          id: 'project-quarantine-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'project-quarantine-operation',
          plan: persistedEditPlan(),
          mutationBinding: {
            rootId,
            workspacePath: '/workspace',
            workspaceKey,
            rootIdentityDigest,
          },
          createdAt: '2026-07-23T00:00:00.000Z',
        }),
      );
      const guard = new SqliteEditSagaLeaseGuard(
        persistence,
        'project-quarantine-executor',
        () => new Date('2026-07-23T00:00:01.000Z'),
      );
      const lease = await guard.acquire(saga, 'forward');
      try {
        persistence.setAccessPreset(task.id, 'auto');
        expect(() => persistence.startTurn(sibling.id, 'must not start')).toThrow(
          MutationQuarantinedError,
        );
        persistence.cancelTurn(task.id, turn.turnId);
        expect(() => persistence.startTurn(task.id, 'must not start')).toThrow(
          MutationQuarantinedError,
        );
      } finally {
        await guard.stop(lease, saga);
        persistence.close();
      }
    });

    it('keeps Stop and the Turn snapshot working while a Task is quarantined (issue #1583)', async () => {
      const { persistence } = createPersistence();
      const rootId = randomUUID();
      const workspaceKey = 'b'.repeat(64);
      const rootIdentityDigest = 'a'.repeat(64);
      const project = persistence.createProject({
        name: 'quarantine stop',
        folders: [
          {
            id: rootId,
            path: '/workspace',
            canonicalPath: '/workspace',
            label: 'workspace',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('owner', false, project.id);
      const turn = persistence.startTurn(task.id, 'edit');
      persistence.queueInput(task.id, 'queued while editing', 'queue-op-1583');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest({
          id: 'project-quarantine-stop-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'project-quarantine-stop-operation',
          plan: persistedEditPlan(),
          mutationBinding: {
            rootId,
            workspacePath: '/workspace',
            workspaceKey,
            rootIdentityDigest,
          },
          createdAt: '2026-07-23T00:00:00.000Z',
        }),
      );
      const guard = new SqliteEditSagaLeaseGuard(
        persistence,
        'project-quarantine-stop-executor',
        () => new Date('2026-07-23T00:00:01.000Z'),
      );
      const lease = await guard.acquire(saga, 'forward');
      try {
        persistence.setAccessPreset(task.id, 'auto');
        // Stop must commit together with its queue advance instead of rolling back.
        const stopped = persistence.cancelTurnAndFinishGoal(task.id, turn.turnId);
        expect(stopped.event).not.toBeNull();
        expect(persistence.getActiveTurnId(task.id)).toBeNull();
        // Quarantine only holds back the next start; the queue stays intact and readable.
        expect(persistence.startNextQueued(task.id)).toBeNull();
        expect(persistence.snapshot(task.id).queued).toHaveLength(1);
      } finally {
        await guard.stop(lease, saga);
        persistence.close();
      }
    });

    artifactIt('projects UI Turn diff paths onto their sealed Workspace root label', async () => {
      const { persistence, path } = createPersistence();
      const rootId = randomUUID();
      const workspaceKey = 'b'.repeat(64);
      const workspacePath = join(dirname(path), 'display-root');
      const workspaceFile = join(workspacePath, 'src', 'a.ts');
      mkdirSync(dirname(workspaceFile), { recursive: true });
      writeFileSync(workspaceFile, 'before');
      // Sealed from the directory that is really there, as production does.
      const rootIdentityDigest = currentWorkspaceRootIdentityDigest(workspacePath)!;
      const project = persistence.createProject({
        name: 'display paths',
        folders: [
          {
            id: rootId,
            path: workspacePath,
            canonicalPath: workspacePath,
            label: 'display-root',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('display diff', false, project.id);
      const turn = persistence.startTurn(task.id, 'write one file using its absolute path');
      const artifacts = await EditArtifactStore.open({
        rootPath: join(dirname(path), 'display-root-artifacts'),
        quotaBytes: 4096,
      });
      await new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'display-root-lease'),
      ).apply({
        id: 'display-root-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'display-root-operation',
        plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
        mutationBinding: { rootId, workspacePath, workspaceKey, rootIdentityDigest },
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      expect(
        persistence.recordWorkspaceReadVerification({
          taskId: task.id,
          turnId: turn.turnId,
          rootId,
          path: workspaceFile,
          content: 'after',
          createdAt: '2026-07-23T00:00:01.000Z',
        }),
      ).toMatchObject({ decision: 'complete' });
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      persistence.completeTurn(task.id, turn.turnId, 'completed');

      expect(persistence.snapshot(task.id).latestTurnDiff).toMatchObject({
        turnId: turn.turnId,
        entries: [expect.objectContaining({ path: 'display-root › src/a.ts' })],
      });
      persistence.close();
    });

    it('lists Turns a restart closed as interrupted in the snapshot (issue #842)', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('interrupted history');
      const finished = persistence.startTurn(task.id, 'finished before the restart');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, finished.turnId, stage);
      persistence.completeTurn(task.id, finished.turnId, 'completed');
      const running = persistence.startTurn(task.id, 'still running at the restart');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.interruptActiveTurns();
      expect(reopened.snapshot(task.id).interruptedTurnIds).toEqual([running.turnId]);
      reopened.close();
    });

    it('canonicalizes Windows FileChange separators without changing a POSIX backslash', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      bindMutationWorkspace(persistence, task.id, dirname(path), 'd'.repeat(64));
      const turn = persistence.startTurn(task.id, 'record one platform-native file change');
      const workspace = persistence.readTurnWorkspaceSetForTask(task.id, turn.turnId);
      const root = workspace?.roots[0];
      expect(root).toBeDefined();

      persistence.recordFileChanges({
        taskId: task.id,
        turnId: turn.turnId,
        changes: [
          {
            rootId: root!.rootId,
            rootLabel: root!.label,
            path: 'src\\nested\\file.ts',
            kind: 'update',
          },
        ],
      });

      expect(persistence.listFileChanges(task.id)[0]?.changes[0]?.path).toBe(
        process.platform === 'win32' ? 'src/nested/file.ts' : 'src\\nested\\file.ts',
      );
      persistence.close();
    });

    artifactIt('uses a verified descendant file read to verify an earlier mkdir Saga', async () => {
      const { persistence, path } = createPersistence();
      const rootId = randomUUID();
      const workspacePath = join(dirname(path), 'mkdir-read-root');
      const directoryPath = join(workspacePath, 'smoke-final');
      const unrelatedDirectoryPath = join(workspacePath, 'unrelated');
      const workspaceFile = join(directoryPath, 'codex.txt');
      mkdirSync(workspacePath, { recursive: true });
      const rootIdentityDigest = currentWorkspaceRootIdentityDigest(workspacePath)!;
      const workspaceKey = mutationWorkspaceKey(workspacePath, rootIdentityDigest);
      const project = persistence.createProject({
        name: 'mkdir read verification',
        folders: [
          {
            id: rootId,
            path: workspacePath,
            canonicalPath: workspacePath,
            label: 'mkdir-read-root',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('mkdir then verify child', false, project.id);
      const turn = persistence.startTurn(task.id, 'create a directory and a verified child file');
      const artifacts = await EditArtifactStore.open({
        rootPath: join(dirname(path), 'mkdir-read-artifacts'),
        quotaBytes: 4096,
      });
      const store = new PersistenceEditSagaStore(persistence);
      const binding = { rootId, workspacePath, workspaceKey, rootIdentityDigest };

      const directorySaga = await new EditSagaExecutor(
        store,
        directoryBoundary(directoryPath),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'mkdir-read-directory-lease'),
      ).apply({
        id: 'mkdir-read-directory-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'mkdir-read-directory-operation',
        plan: persistedMkdirPlan(directoryPath),
        mutationBinding: binding,
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      const unrelatedDirectorySaga = await new EditSagaExecutor(
        store,
        directoryBoundary(unrelatedDirectoryPath),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'mkdir-read-unrelated-lease'),
      ).apply({
        id: 'mkdir-read-unrelated-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'mkdir-read-unrelated-operation',
        plan: persistedMkdirPlan(unrelatedDirectoryPath),
        mutationBinding: binding,
        createdAt: new Date(Date.parse(directorySaga.updatedAt) + 1_000).toISOString(),
      });
      writeFileSync(workspaceFile, 'before');
      const fileSaga = await new EditSagaExecutor(
        store,
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'mkdir-read-file-lease'),
      ).apply({
        id: 'mkdir-read-file-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'mkdir-read-file-operation',
        plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
        mutationBinding: binding,
        createdAt: new Date(Date.parse(unrelatedDirectorySaga.updatedAt) + 1_000).toISOString(),
      });

      expect(
        persistence.recordWorkspaceReadVerification({
          taskId: task.id,
          turnId: turn.turnId,
          rootId,
          path: workspaceFile,
          content: 'after',
          createdAt: new Date(Date.parse(fileSaga.updatedAt) + 1_000).toISOString(),
        }),
      ).toMatchObject({ sagaId: 'mkdir-read-file-saga', decision: 'complete' });
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .filter(({ kind }) => kind === 'verification_passed')
          .map(({ criterionId }) => criterionId)
          .sort(),
      ).toEqual(['verification:mkdir-read-directory-saga', 'verification:mkdir-read-file-saga']);
      expect(
        persistence.recordAssuranceVerification({
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: unrelatedDirectorySaga.id,
          outcome: 'passed',
          failureClass: null,
          createdAt: new Date(Date.parse(fileSaga.updatedAt) + 2_000).toISOString(),
        }),
      ).toMatchObject({ decision: 'complete' });
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      expect(() => persistence.completeTurn(task.id, turn.turnId, 'completed')).not.toThrow();
      persistence.close();
    });

    artifactIt(
      'verifies committed Edit Saga post-images on disk so a Turn without a model read-back completes',
      async () => {
        const { persistence, path } = createPersistence();
        const rootId = randomUUID();
        const workspacePath = join(dirname(path), 'issue-466-root');
        const directoryPath = join(workspacePath, 'created');
        const workspaceFile = join(directoryPath, 'one-line.txt');
        mkdirSync(workspacePath, { recursive: true });
        const rootIdentityDigest = currentWorkspaceRootIdentityDigest(workspacePath)!;
        const workspaceKey = mutationWorkspaceKey(workspacePath, rootIdentityDigest);
        const project = persistence.createProject({
          name: 'issue 466 verification',
          folders: [
            {
              id: rootId,
              path: workspacePath,
              canonicalPath: workspacePath,
              label: 'issue-466-root',
              role: 'primary',
              workspaceKey,
              rootIdentityDigest,
            },
          ],
        });
        const task = persistence.createTask('create one file', false, project.id);
        const turn = persistence.startTurn(task.id, 'Project内に1行のファイルを新規作成して');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(dirname(path), 'issue-466-artifacts'),
          quotaBytes: 4096,
        });
        const store = new PersistenceEditSagaStore(persistence);
        const binding = { rootId, workspacePath, workspaceKey, rootIdentityDigest };
        const directorySaga = await new EditSagaExecutor(
          store,
          directoryBoundary(directoryPath),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'issue-466-directory-lease'),
        ).apply({
          id: 'issue-466-directory-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'issue-466-directory-operation',
          plan: persistedMkdirPlan(directoryPath),
          mutationBinding: binding,
          createdAt: '2026-07-23T00:00:00.000Z',
        });
        writeFileSync(workspaceFile, 'before');
        const fileSaga = await new EditSagaExecutor(
          store,
          fileBoundary(workspaceFile, artifacts),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'issue-466-file-lease'),
        ).apply({
          id: 'issue-466-file-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'issue-466-file-operation',
          plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
          mutationBinding: binding,
          createdAt: new Date(Date.parse(directorySaga.updatedAt) + 1_000).toISOString(),
        });

        // Claude Code finishes its Turn straight after the approved write, with no read_file of
        // its own, so nothing has produced verification evidence yet (issue #466).
        expect(
          persistence
            .listEvidenceRecords(task.id, turn.turnId)
            .some(({ kind }) => kind === 'verification_passed'),
        ).toBe(false);

        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, turn.turnId, stage);
        // Completion verifies the post-images itself, in the transaction that terminalizes the
        // Turn, so a correct edit no longer needs the model to have read it back.
        expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
          type: 'turn.completed',
          state: 'completed',
        });
        expect(
          persistence
            .listEvidenceRecords(task.id, turn.turnId)
            .filter(({ kind }) => kind === 'verification_passed')
            .map(({ criterionId, producer, trust }) => ({ criterionId, producer, trust }))
            .sort((left, right) => left.criterionId.localeCompare(right.criterionId)),
        ).toEqual([
          {
            criterionId: `verification:${directorySaga.id}`,
            producer: 'assurance-controller',
            trust: 'main-observed',
          },
          {
            criterionId: `verification:${fileSaga.id}`,
            producer: 'assurance-controller',
            trust: 'main-observed',
          },
        ]);
        // Re-running the verification is a no-op rather than a second terminal Assurance round.
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: new Date(Date.parse(fileSaga.updatedAt) + 1_000).toISOString(),
          }),
        ).toEqual([]);
        persistence.close();
      },
    );

    it('completes a Leader Turn after an integrated Worker worktree has been removed', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'completed',
        repositoryState: 'cleaned',
        recordVerification: true,
      });
      try {
        expect(existsSync(fixture.worktreePath)).toBe(false);
        expect(
          fixture.persistence.verifyCommittedEditSagaPostImages({
            taskId: fixture.taskId,
            turnId: fixture.turnId,
            createdAt: '2026-07-23T00:01:00.000Z',
          }),
        ).toEqual([]);
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          fixture.persistence.changeStage(fixture.taskId, fixture.turnId, stage);
        expect(
          fixture.persistence.completeTurn(fixture.taskId, fixture.turnId, 'completed'),
        ).toMatchObject({ type: 'turn.completed', state: 'completed' });
        expect(
          fixture.persistence
            .listEvidenceRecords(fixture.taskId, fixture.turnId)
            .filter(({ kind }) => kind === 'verification_passed')
            .map(({ criterionId }) => criterionId),
        ).toEqual([`verification:${fixture.sagaId}`]);
      } finally {
        fixture.persistence.close();
      }
    });

    it('still requires verification evidence after an integrated Worker worktree is gone', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'completed',
        repositoryState: 'cleaned',
        recordVerification: false,
      });
      try {
        expect(existsSync(fixture.worktreePath)).toBe(false);
        expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
          `verification:${fixture.sagaId}`,
        ]);
        expect(
          fixture.persistence
            .listEvidenceRecords(fixture.taskId, fixture.turnId)
            .some(({ kind }) => kind === 'verification_passed'),
        ).toBe(false);
      } finally {
        fixture.persistence.close();
      }
    });

    it.each([
      { phase: 'integrating', repositoryState: 'ready' },
      { phase: 'integrating', repositoryState: 'integrated' },
      { phase: 'running', repositoryState: 'active' },
    ] as const)(
      'keeps Worker Saga verification open while isolation is $phase/$repositoryState',
      async ({ phase, repositoryState }) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase,
          repositoryState,
          recordVerification: true,
        });
        try {
          expect(existsSync(fixture.worktreePath)).toBe(false);
          expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
            `verification:${fixture.sagaId}`,
          ]);
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it.each(['update', 'delete'] as const)(
      'records Main verification for an isolated Worker %s Saga before integration so the Leader Turn completes without a read-back',
      async (operation) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase: 'completed',
          repositoryState: 'cleaned',
          recordVerification: false,
          operation,
          realIsolatedIdentity: true,
          verifyBeforeIntegration: true,
        });
        try {
          expect(fixture.verifications).toEqual([[], []]);
          expect(existsSync(fixture.worktreePath)).toBe(false);
          for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
            fixture.persistence.changeStage(fixture.taskId, fixture.turnId, stage);
          expect(
            fixture.persistence.completeTurn(fixture.taskId, fixture.turnId, 'completed'),
          ).toMatchObject({ type: 'turn.completed', state: 'completed' });
          expect(
            fixture.persistence
              .listEvidenceRecords(fixture.taskId, fixture.turnId)
              .filter(({ kind }) => kind === 'verification_passed')
              .map(({ criterionId, producer, trust }) => ({ criterionId, producer, trust })),
          ).toEqual([
            {
              criterionId: `verification:${fixture.sagaId}`,
              producer: 'assurance-controller',
              trust: 'main-observed',
            },
          ]);
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it('completes a Leader Turn whose Worker changed its own edit afterwards, without evidence', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'completed',
        repositoryState: 'cleaned',
        recordVerification: false,
        operation: 'update',
        realIsolatedIdentity: true,
        verifyBeforeIntegration: true,
        tamperBeforeVerification: true,
      });
      try {
        expect(fixture.verifications).toEqual([
          [`verification:${fixture.sagaId}`],
          [`verification:${fixture.sagaId}`],
        ]);
        expect(
          fixture.persistence
            .listEvidenceRecords(fixture.taskId, fixture.turnId)
            .some(({ kind }) => kind === 'verification_passed'),
        ).toBe(false);
        // Main looked before integration and saw a different file: recorded once, never as evidence.
        expect(
          fixture.persistence
            .listAssuranceRounds(fixture.taskId, fixture.turnId, fixture.sagaId)
            .map(({ outcome, failureClass }) => ({ outcome, failureClass })),
        ).toEqual([{ outcome: 'failed', failureClass: 'verification' }]);
        completeLeaderTurn(fixture);
        expect(
          fixture.persistence
            .listEvidenceRecords(fixture.taskId, fixture.turnId)
            .some(({ kind }) => kind === 'verification_passed'),
        ).toBe(false);
      } finally {
        fixture.persistence.close();
      }
    });

    it('verifies only the active Turn when one isolation holds Worker Sagas from more than one Turn', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'completed',
        repositoryState: 'cleaned',
        recordVerification: false,
        operation: 'update',
        realIsolatedIdentity: true,
        verifyBeforeIntegration: true,
        rewriteInLaterTurn: true,
      });
      try {
        // The earlier Turn has already finished, so its overwritten Saga is neither verified nor
        // reported. The active Turn's Saga holds and its Leader Turn completes.
        expect(fixture.verifications).toEqual([[], []]);
        expect(
          fixture.persistence
            .listAssuranceRounds(fixture.taskId, fixture.earlierTurnId, fixture.earlierSagaId)
            .map(({ decision }) => decision),
        ).toEqual([]);
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          fixture.persistence.changeStage(fixture.taskId, fixture.turnId, stage);
        expect(
          fixture.persistence.completeTurn(fixture.taskId, fixture.turnId, 'completed'),
        ).toMatchObject({ type: 'turn.completed', state: 'completed' });
        expect(
          fixture.persistence
            .listEvidenceRecords(fixture.taskId, fixture.turnId)
            .filter(({ kind }) => kind === 'verification_passed')
            .map(({ criterionId }) => criterionId),
        ).toEqual([`verification:${fixture.sagaId}`]);
      } finally {
        fixture.persistence.close();
      }
    });

    it.each(['running', 'completed'] as const)(
      'refuses to verify isolated Worker Sagas while the isolation is %s',
      async (phase) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase,
          repositoryState: phase === 'running' ? 'active' : 'cleaned',
          recordVerification: false,
        });
        try {
          expect(() =>
            fixture.persistence.verifyTeamExecutionIsolationEditSagaPostImages({
              executionId: fixture.executionId,
              createdAt: '2026-07-23T00:02:00.000Z',
            }),
          ).toThrow(OperationConflictError);
          expect(
            fixture.persistence
              .listEvidenceRecords(fixture.taskId, fixture.turnId)
              .some(({ kind }) => kind === 'verification_passed'),
          ).toBe(false);
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it.each(['failed', 'canceled'] as const)(
      'completes a Leader Turn whose Worker isolation was quarantined before the Worker changes were committed (execution %s, issue #568)',
      async (execution) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase: 'running',
          repositoryState: 'active',
          recordVerification: false,
        });
        try {
          quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution });
          expect(
            fixture.persistence.verifyCommittedEditSagaPostImages({
              taskId: fixture.taskId,
              turnId: fixture.turnId,
              createdAt: '2026-07-23T00:01:00.000Z',
            }),
          ).toEqual([]);
          // The Worker's change is not in the Workspace, so the Turn neither lists it as an edit
          // nor records verification evidence for it.
          expect(turnDiffPaths(completeLeaderTurn(fixture))).toEqual([]);
          expect(
            fixture.persistence
              .listEvidenceRecords(fixture.taskId, fixture.turnId)
              .some(({ kind }) => kind === 'verification_passed'),
          ).toBe(false);
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it('judges a Worker Saga quarantined after integration by its pre-integration evidence (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: true,
      });
      try {
        quarantineIsolatedWorkerEdit(fixture, { heads: 'integrated', execution: 'completed' });
        expect(existsSync(fixture.worktreePath)).toBe(false);
        expect(turnDiffPaths(completeLeaderTurn(fixture))).toEqual(['created.txt']);
      } finally {
        fixture.persistence.close();
      }
    });

    it('keeps a Worker Saga quarantined after integration open without pre-integration evidence (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: false,
      });
      try {
        quarantineIsolatedWorkerEdit(fixture, { heads: 'integrated', execution: 'completed' });
        expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
          `verification:${fixture.sagaId}`,
        ]);
      } finally {
        fixture.persistence.close();
      }
    });

    it('keeps a Worker Saga open while its quarantined isolation can still be resumed (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: true,
      });
      try {
        // A Graph Mission resumes a quarantined isolation whose execution is waiting_resume, so the
        // Worker's changes may still be integrated later.
        quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution: 'waiting_resume' });
        expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
          `verification:${fixture.sagaId}`,
        ]);
      } finally {
        fixture.persistence.close();
      }
    });

    it.each([true, false])(
      'gates a sealed but unintegrated Worker commit on its pre-integration evidence (evidence recorded: %s, issue #568)',
      async (recordVerification) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase: 'running',
          repositoryState: 'active',
          recordVerification,
        });
        try {
          // The Worker commit was sealed but its integration was never recorded. A merge whose HEAD
          // was not written cannot be ruled out, so the Saga is not dropped as outside the Workspace.
          quarantineIsolatedWorkerEdit(fixture, { heads: 'worker', execution: 'canceled' });
          if (recordVerification) expect(turnDiffPaths(completeLeaderTurn(fixture))).toEqual([]);
          else
            expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
              `verification:${fixture.sagaId}`,
            ]);
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it.each(['holds', 'clobbered'] as const)(
      'still re-reads the Leader Saga when a Worker isolation on its root was left unintegrated (Leader post-image %s, issue #568)',
      async (leaderPostImage) => {
        const fixture = await commitIsolatedWorkerEdit({
          phase: 'running',
          repositoryState: 'active',
          recordVerification: false,
        });
        try {
          quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution: 'failed' });
          const leader = await commitLeaderWorkspaceEdit(fixture);
          if (leaderPostImage === 'holds') {
            expect(turnDiffPaths(completeLeaderTurn(fixture))).toEqual(['leader.txt']);
            expect(
              fixture.persistence
                .listEvidenceRecords(fixture.taskId, fixture.turnId)
                .filter(({ kind }) => kind === 'verification_passed')
                .map(({ criterionId }) => criterionId),
            ).toEqual([`verification:${leader.sagaId}`]);
          } else {
            writeFileSync(leader.workspaceFile, 'clobbered');
            // Re-read, seen to be different, and marked: neither verified nor a failed Turn.
            const event = completeLeaderTurn(fixture);
            expect(turnDiffPaths(event)).toEqual(['leader.txt']);
            expect(event).toMatchObject({ diff: [{ status: 'external_drift' }] });
            expect(
              fixture.persistence
                .listEvidenceRecords(fixture.taskId, fixture.turnId)
                .some(({ kind }) => kind === 'verification_passed'),
            ).toBe(false);
          }
        } finally {
          fixture.persistence.close();
        }
      },
    );

    it('does not drop a Workspace Saga whose binding a quarantined isolation record claims (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: false,
      });
      try {
        quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution: 'failed' });
        const leader = await commitLeaderWorkspaceEdit(fixture);
        writeFileSync(leader.workspaceFile, 'clobbered');
        // A tampered or misrecorded isolation that names the Turn's own Workspace root as its
        // isolated root must not turn the Leader's write into a Worker change outside the Workspace.
        const isolation = fixture.persistence.getTeamExecutionIsolation(fixture.executionId);
        if (isolation === null) throw new Error('isolation missing');
        fixture.persistence.updateTeamExecutionIsolation({
          executionId: fixture.executionId,
          phase: 'quarantined',
          roots: isolation.roots.map((root) => ({
            ...root,
            isolatedMutationKey: root.mutationKey,
            isolatedIdentity: root.identity,
          })),
          now: '2026-07-23T00:00:11.000Z',
        });
        expect(
          [
            ...fixture.persistence.verifyCommittedEditSagaPostImages({
              taskId: fixture.taskId,
              turnId: fixture.turnId,
              createdAt: '2026-07-23T00:00:12.000Z',
            }),
          ].sort(),
        ).toEqual([`verification:${fixture.sagaId}`, `verification:${leader.sagaId}`].sort());
        // The Leader's file was seen to be changed; only the Worker's Saga cannot be judged.
        expect(refusedTurnCompletion(fixture).openCriterionIds).toEqual([
          `verification:${fixture.sagaId}`,
        ]);
      } finally {
        fixture.persistence.close();
      }
    });

    it('treats an unreadable Worker isolation record as no record (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: false,
      });
      try {
        quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution: 'failed' });
      } finally {
        fixture.persistence.close();
      }
      const raw = new Database(fixture.path);
      raw
        .prepare('UPDATE team_execution_isolations SET roots_json = ? WHERE execution_id = ?')
        .run('[]', fixture.executionId);
      raw.close();
      const persistence = new SqlitePersistenceClient(fixture.path);
      try {
        // The record can no longer say the Worker's change stayed out of the Workspace, so the
        // criterion stays open, and the Turn's diff still loads rather than failing on the record.
        expect(refusedTurnCompletion({ ...fixture, persistence }).openCriterionIds).toEqual([
          `verification:${fixture.sagaId}`,
        ]);
        expect(
          turnDiffPaths(persistence.completeTurn(fixture.taskId, fixture.turnId, 'failed')),
        ).toEqual(['created.txt']);
        expect(persistence.snapshot(fixture.taskId).latestTurnDiff?.turnId).toBe(fixture.turnId);
      } finally {
        persistence.close();
      }
    });

    it('leaves an unintegrated Worker change out of the files the context reminder says the Turn changed (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: false,
      });
      try {
        quarantineIsolatedWorkerEdit(fixture, { heads: 'none', execution: 'failed' });
        const leader = await commitLeaderWorkspaceEdit(fixture);
        // The reminder restated after a compaction tells the Leader not to redo work on these paths,
        // so a Worker change that never reached the Workspace must not be listed among them.
        const reminder = (
          fixture.persistence as unknown as {
            liveStateForReminder(
              taskId: string,
              turnId: string,
            ): { touchedPaths?: readonly string[] };
          }
        ).liveStateForReminder(fixture.taskId, fixture.turnId);
        expect(reminder.touchedPaths).toEqual([leader.workspaceFile]);
        expect(
          fixture.persistence.getTurnDiff(fixture.taskId, fixture.turnId).map(({ path }) => path),
        ).toEqual([leader.workspaceFile]);
      } finally {
        fixture.persistence.close();
      }
    });

    it('classifies a Worker Saga by the repository its root maps to in a multi-repository isolation (issue #568)', async () => {
      const fixture = await commitIsolatedWorkerEdit({
        phase: 'running',
        repositoryState: 'active',
        recordVerification: true,
      });
      try {
        const { persistence, executionId } = fixture;
        const isolation = persistence.getTeamExecutionIsolation(executionId);
        const sagaRoot = isolation?.roots[0];
        const sagaRepository = isolation?.repositories[0];
        if (sagaRoot === undefined || sagaRepository === undefined)
          throw new Error('isolation missing');
        // Integration takes the Primary repository last, so an integration that fails on it leaves
        // the Secondary repository integrated and the Primary one, which holds this Saga, only sealed.
        const secondary = {
          ordinal: 1,
          repoPath: join(dirname(fixture.path), 'issue-568-secondary-repository'),
          worktreePath: join(dirname(fixture.path), 'issue-568-secondary-worktree'),
          baseHead: 'a'.repeat(40),
          workerHead: 'd'.repeat(40),
          integratedHead: null,
          state: 'ready' as const,
          changedFiles: ['secondary.txt'],
        };
        const primary = {
          ...sagaRepository,
          ordinal: 2,
          workerHead: 'b'.repeat(40),
          state: 'ready' as const,
        };
        persistence.updateTeamExecutionIsolation({
          executionId,
          phase: 'finalizing',
          repositories: [secondary, primary],
          roots: [
            { ...sagaRoot, repositoryOrdinal: 2 },
            {
              rootId: 'issue-568-secondary-root',
              rootLabel: 'secondary',
              role: 'secondary',
              repositoryOrdinal: 1,
              sourcePath: secondary.repoPath,
              isolatedPath: secondary.worktreePath,
              identity: '1'.repeat(64),
              mutationKey: '2'.repeat(64),
              isolatedIdentity: '3'.repeat(64),
              isolatedMutationKey: '4'.repeat(64),
            },
          ],
          now: '2026-07-23T00:00:05.000Z',
        });
        persistence.updateTeamExecutionIsolation({
          executionId,
          phase: 'waiting_integration',
          now: '2026-07-23T00:00:05.500Z',
        });
        persistence.updateTeamExecutionIsolation({
          executionId,
          phase: 'integrating',
          repositories: [
            { ...secondary, integratedHead: 'e'.repeat(40), state: 'integrated' },
            primary,
          ],
          now: '2026-07-23T00:00:06.000Z',
        });
        const integrating = persistence.getTeamExecutionIsolation(executionId);
        if (integrating === null) throw new Error('isolation missing');
        persistence.updateTeamExecutionIsolation({
          executionId,
          phase: 'quarantined',
          repositories: integrating.repositories.map((repository) => ({
            ...repository,
            state: 'quarantined' as const,
          })),
          reason: 'Repository integration failed',
          now: '2026-07-23T00:00:07.000Z',
        });
        const now = '2026-07-23T00:00:09.000Z';
        persistence.transitionTeamExecution({
          executionId,
          to: 'queued',
          queueReason: 'global_concurrency',
          now,
        });
        persistence.transitionTeamExecution({ executionId, to: 'running', now });
        persistence.transitionTeamExecution({ executionId, to: 'failed', now });
        // Sealed, not integrated: judged by its pre-integration evidence and not listed as an edit
        // in the Workspace, whatever the other repository of the isolation recorded.
        expect(turnDiffPaths(completeLeaderTurn(fixture))).toEqual([]);
      } finally {
        fixture.persistence.close();
      }
    });

    it('completes a Turn whose edited file was changed afterwards, without evidence and marked in the diff', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspacePath = dirname(path);
      bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
      const turn = persistence.startTurn(task.id, 'an edit that does not survive the Turn');
      const workspaceFile = join(workspacePath, 'issue-466-clobbered.txt');
      writeFileSync(workspaceFile, 'before');
      const artifacts = new PersistenceTestArtifacts();
      const saga = await new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'issue-466-clobbered-lease'),
      ).apply({
        id: 'issue-466-clobbered-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'issue-466-clobbered-operation',
        plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
        createdAt: '2026-07-23T00:00:00.000Z',
      });

      writeFileSync(workspaceFile, 'reverted by something else');
      expect(
        persistence.verifyCommittedEditSagaPostImages({
          taskId: task.id,
          turnId: turn.turnId,
          createdAt: '2026-07-23T00:00:01.000Z',
        }),
      ).toEqual([`verification:${saga.id}`]);
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .some(({ kind }) => kind === 'verification_passed'),
      ).toBe(false);

      rmSync(workspaceFile);
      expect(
        persistence.verifyCommittedEditSagaPostImages({
          taskId: task.id,
          turnId: turn.turnId,
          createdAt: '2026-07-23T00:00:02.000Z',
        }),
      ).toEqual([`verification:${saga.id}`]);

      // The edit landed and something in the Turn replaced it later (a clean-up here). That is not
      // a failure of the work, so the Turn completes; it is not verification either.
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      const completion = persistence.completeTurnAndFinishGoal(task.id, turn.turnId, 'completed');
      expect(completion.unconfirmedEdits).toEqual({ changed: [saga.id], unconfirmed: [] });
      expect(completion.event).toMatchObject({
        type: 'turn.completed',
        state: 'completed',
        diff: [{ kind: 'update', status: 'external_drift', actualHash: null }],
      });
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .some(({ kind }) => kind === 'verification_passed'),
      ).toBe(false);
      // The mark is what completion saw, so it survives a reload even if the file comes back.
      writeFileSync(workspaceFile, 'after');
      expect(persistence.snapshot(task.id).latestTurnDiff?.entries).toMatchObject([
        { kind: 'update', status: 'external_drift', actualHash: null },
      ]);
      persistence.close();
    });

    artifactIt(
      'withholds a batch Saga verification until every one of its operations still holds',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = dirname(path);
        bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
        const turn = persistence.startTurn(task.id, 'update one file and delete another');
        const updatePath = join(workspacePath, 'batch-update.txt');
        const deletePath = join(workspacePath, 'batch-delete.txt');
        writeFileSync(updatePath, 'before');
        writeFileSync(deletePath, 'doomed');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(workspacePath, 'batch-artifacts'),
          quotaBytes: 4096,
        });
        const saga = await new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          updateAndDeleteBoundary(artifacts, updatePath, deletePath),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'batch-lease'),
        ).apply({
          id: 'batch-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'batch-operation',
          plan: persistedUpdateAndDeletePlan(updatePath, deletePath),
          createdAt: '2026-07-23T00:00:00.000Z',
        });
        expect(saga.state).toBe('committed');
        expect(readFileSync(updatePath, 'utf8')).toBe('after');
        expect(existsSync(deletePath)).toBe(false);

        // The update still matches, so a per-file check would close the criterion here. The
        // deletion no longer holds, and the Saga is only as verified as its weakest operation.
        writeFileSync(deletePath, 'brought back');
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:01.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);
        expect(
          persistence
            .listEvidenceRecords(task.id, turn.turnId)
            .some(({ kind }) => kind === 'verification_passed'),
        ).toBe(false);

        rmSync(deletePath);
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:02.000Z',
          }),
        ).toEqual([]);
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, turn.turnId, stage);
        expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
          state: 'completed',
        });
        persistence.close();
      },
    );

    artifactIt(
      're-checks a Saga whose evidence was earned before a later Saga rewrote the same file',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = dirname(path);
        bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
        const turn = persistence.startTurn(task.id, 'edit the same file twice');
        const workspaceFile = join(workspacePath, 'rewritten.txt');
        writeFileSync(workspaceFile, 'A');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(workspacePath, 'rewritten-artifacts'),
          quotaBytes: 4096,
        });
        const store = new PersistenceEditSagaStore(persistence);
        const commit = async (from: string, to: string, id: string) =>
          new EditSagaExecutor(
            store,
            fileBoundary(workspaceFile, artifacts, from, to),
            artifacts,
            undefined,
            new SqliteEditSagaLeaseGuard(persistence, `${id}-lease`),
          ).apply({
            id,
            taskId: task.id,
            turnId: turn.turnId,
            operationId: `${id}-operation`,
            plan: persistedEditPlan(from, to, workspaceFile, workspaceFile),
            createdAt: `2026-07-23T00:00:0${id === 'rewrite-a-to-b' ? '0' : '2'}.000Z`,
          });

        const first = await commit('A', 'B', 'rewrite-a-to-b');
        // The model read B back, which is exactly how evidence was earned before Main did its own
        // verification — and that evidence stays valid in the ledger for ever after.
        expect(
          persistence.recordWorkspaceReadVerification({
            taskId: task.id,
            turnId: turn.turnId,
            rootId: 'legacy-primary',
            path: workspaceFile,
            content: 'B',
            createdAt: '2026-07-23T00:00:01.000Z',
          }),
        ).toMatchObject({ sagaId: first.id, decision: 'complete' });
        const second = await commit('B', 'C', 'rewrite-b-to-c');

        // B is gone: only C describes the file now. Neither Saga may be verified while C is not
        // what is on disk, however complete the first Saga's Assurance round already is.
        writeFileSync(workspaceFile, 'something else entirely');
        expect(
          [
            ...persistence.verifyCommittedEditSagaPostImages({
              taskId: task.id,
              turnId: turn.turnId,
              createdAt: '2026-07-23T00:00:03.000Z',
            }),
          ].sort(),
        ).toEqual([`verification:${first.id}`, `verification:${second.id}`].sort());

        // C restored: the last writer for the path holds, so both Sagas in the chain hold with it.
        writeFileSync(workspaceFile, 'C');
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:04.000Z',
          }),
        ).toEqual([]);
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, turn.turnId, stage);
        expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
          state: 'completed',
        });
        persistence.close();
      },
    );

    artifactIt.each(['delayed cleanup', 'equal timestamps', 'clock rollback'] as const)(
      'uses actual Saga commit order despite %s',
      async (scenario) => {
        const fixture = await createCommitOrderFixture(scenario);
        const { persistence, path, workspaceFile, first, second } = fixture;
        try {
          // Both commits used the real executor, journal and filesystem. IDs deliberately sort
          // against commit order; only the first Saga's cleanup is delayed past the second commit.
          expect.soft(readFileSync(workspaceFile, 'utf8')).toBe('C');
          const verify = () =>
            persistence.verifyCommittedEditSagaPostImages({
              taskId: first.taskId,
              turnId: first.turnId,
              createdAt: '2099-07-23T00:00:00.000Z',
            });
          expect.soft(verify()).toEqual([]);
          writeFileSync(workspaceFile, 'B');
          expect
            .soft([...verify()].sort())
            .toEqual([`verification:${first.id}`, `verification:${second.id}`].sort());
          persistence.close();
          const raw = new Database(path);
          raw.exec('VACUUM');
          expect(
            raw
              .prepare('SELECT id, commit_sequence FROM edit_sagas ORDER BY commit_sequence')
              .all(),
          ).toEqual([
            { id: first.id, commit_sequence: 1 },
            { id: second.id, commit_sequence: 2 },
          ]);
          raw.close();
          const reopened = new SqlitePersistenceClient(path);
          try {
            writeFileSync(workspaceFile, 'C');
            expect(
              reopened.verifyCommittedEditSagaPostImages({
                taskId: first.taskId,
                turnId: first.turnId,
                createdAt: '2099-07-23T00:00:01.000Z',
              }),
            ).toEqual([]);
          } finally {
            reopened.close();
          }
        } finally {
          persistence.close();
        }
      },
    );

    artifactIt(
      'migrates legacy Saga journals without inventing commit order and reopens idempotently',
      async () => {
        const { persistence, path, workspaceFile, first, second, artifacts } =
          await createCommitOrderFixture('delayed cleanup');
        const separateFile = join(dirname(path), 'separate.txt');
        writeFileSync(separateFile, 'before');
        const separate = await new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(separateFile, artifacts),
          artifacts,
        ).apply({
          id: 'legacy-separate',
          taskId: first.taskId,
          turnId: first.turnId,
          operationId: 'legacy-separate',
          plan: persistedEditPlan('before', 'after', separateFile, separateFile),
          createdAt: first.createdAt,
        });
        const snapshots = [persistence.getEditSaga(first.id), second, separate];
        const evidence = persistence.listEvidenceRecords(first.taskId, first.turnId);
        persistence.close();
        const raw = new Database(path);
        raw.exec(`
        DROP INDEX edit_sagas_commit_order;
        ALTER TABLE edit_sagas DROP COLUMN commit_sequence;
        DELETE FROM schema_migrations WHERE version = 90;
      `);
        raw.close();
        for (let attempt = 0; attempt < 2; attempt++) {
          const reopened = new SqlitePersistenceClient(path);
          try {
            expect(snapshots.map(({ id }) => reopened.getEditSaga(id))).toEqual(snapshots);
            expect(reopened.listEvidenceRecords(first.taskId, first.turnId)).toEqual(
              expect.arrayContaining([...evidence]),
            );
            for (const content of ['C', 'B']) {
              writeFileSync(workspaceFile, content);
              // The disjoint legacy edit still verifies; conflicting legacy writes remain open.
              expect(
                [
                  ...reopened.verifyCommittedEditSagaPostImages({
                    taskId: first.taskId,
                    turnId: first.turnId,
                    createdAt: '2099-07-23T00:00:00.000Z',
                  }),
                ].sort(),
              ).toEqual([`verification:${first.id}`, `verification:${second.id}`].sort());
            }
          } finally {
            reopened.close();
          }
        }
        const migrated = new Database(path);
        expect(migrated.prepare('SELECT commit_sequence FROM edit_sagas').all()).toEqual([
          { commit_sequence: null },
          { commit_sequence: null },
          { commit_sequence: null },
        ]);
        migrated.close();
        const reopened = new SqlitePersistenceClient(path);
        try {
          const committed = await new EditSagaExecutor(
            new PersistenceEditSagaStore(reopened),
            fileBoundary(workspaceFile, artifacts, 'B', 'D'),
            artifacts,
          ).apply({
            id: 'new-ordered',
            taskId: first.taskId,
            turnId: first.turnId,
            operationId: 'new-ordered',
            plan: persistedEditPlan('B', 'D', workspaceFile, workspaceFile),
            createdAt: first.createdAt,
          });
          expect(committed.state).toBe('committed');
          expect(
            reopened.verifyCommittedEditSagaPostImages({
              taskId: first.taskId,
              turnId: first.turnId,
              createdAt: '2099-07-23T00:00:01.000Z',
            }),
          ).toEqual([]);
        } finally {
          reopened.close();
        }
      },
    );

    artifactIt('rolls back the Saga commit sequence with failed commit evidence', async () => {
      const { persistence, path, workspaceFile, first, artifacts } =
        await createCommitOrderFixture('delayed cleanup');
      const raw = new Database(path);
      const apply = (id: string) =>
        new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(workspaceFile, artifacts, 'C', 'D'),
          artifacts,
        ).apply({
          id,
          taskId: first.taskId,
          turnId: first.turnId,
          operationId: id,
          plan: persistedEditPlan('C', 'D', workspaceFile, workspaceFile),
          createdAt: first.createdAt,
        });
      try {
        raw.exec(`CREATE TRIGGER reject_commit_evidence BEFORE INSERT ON evidence_records
          WHEN NEW.kind = 'edit_saga_committed' BEGIN SELECT RAISE(ABORT, 'evidence failure'); END;`);
        expect(await apply('rejected-commit')).toMatchObject({ state: 'restored' });
        expect(
          raw.prepare('SELECT commit_sequence FROM edit_sagas WHERE id = ?').get('rejected-commit'),
        ).toEqual({ commit_sequence: null });
        expect(
          persistence
            .listEvidenceRecords(first.taskId, first.turnId)
            .some(({ criterionId }) => criterionId === 'edit-saga:rejected-commit'),
        ).toBe(false);
        expect(readFileSync(workspaceFile, 'utf8')).toBe('C');
        raw.exec('DROP TRIGGER reject_commit_evidence');
        expect(await apply('next-commit')).toMatchObject({ state: 'committed' });
        expect(
          raw.prepare('SELECT commit_sequence FROM edit_sagas WHERE id = ?').get('next-commit'),
        ).toEqual({ commit_sequence: 3 });
      } finally {
        raw.close();
        persistence.close();
      }
    });

    artifactIt(
      'verifies through the native read session when one is bound, and refuses a swapped parent',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = join(dirname(path), 'native-observed-root');
        const nested = join(workspacePath, 'nested');
        const decoy = join(workspacePath, 'decoy');
        mkdirSync(nested, { recursive: true });
        mkdirSync(decoy);
        bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
        const turn = persistence.startTurn(task.id, 'verify through the addon');
        const workspaceFile = join(nested, 'one-line.txt');
        writeFileSync(workspaceFile, 'before');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(dirname(path), 'native-observed-artifacts'),
          quotaBytes: 4096,
        });
        const saga = await new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(workspaceFile, artifacts),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'native-observed-lease'),
        ).apply({
          id: 'native-observed-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'native-observed-operation',
          plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
          createdAt: '2026-07-23T00:00:00.000Z',
        });

        // The same addon the Edit Saga writes through, bound as the verifier's observer.
        const native = loadNativeSafeFs({ addonPath: nativeSafeFsAddonPath() });
        const bindObserver = (client: SqlitePersistenceClient) =>
          client.setSealedPostImageObserver((root) => {
            const identity = lstatSync(root.workspacePath, { bigint: true });
            const session = native.openReadSession({
              rootId: root.rootId,
              workspacePath: root.workspacePath,
              rootDev: identity.dev.toString(),
              rootIno: identity.ino.toString(),
              workspaceKey: root.workspaceKey,
            });
            return {
              rootIdentityDigest: session.rootIdentityDigest,
              observe: (segments: readonly string[]) =>
                native.observeSealedPostImage(session, segments),
              close: () => native.closeReadSession(session),
            };
          });
        bindObserver(persistence);

        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:01.000Z',
          }),
        ).toEqual([]);

        // Byte-identical decoy behind a swapped parent: the openat chain never reaches it, so the
        // Saga stays unverified even though every path still resolves and the bytes still match.
        writeFileSync(join(decoy, 'one-line.txt'), 'after');
        rmSync(nested, { recursive: true });
        symlinkSync(decoy, nested);
        expect(readFileSync(workspaceFile, 'utf8')).toBe('after');

        const reopened = new SqlitePersistenceClient(path);
        bindObserver(reopened);
        expect(
          reopened.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:02.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);
        reopened.close();

        // A root the observer cannot open at all — an exclusive mutation session holds it, or the
        // backend refuses — leaves every endpoint under it unverified. "Cannot verify" is not
        // "verified", and it is not "failed verification" either: the criterion simply stays open.
        const blocked = new SqlitePersistenceClient(path);
        blocked.setSealedPostImageObserver(() => {
          throw new NativeSafeFsError('LOCK_BUSY', 'Failed to share-lock workspace root');
        });
        expect(
          blocked.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:03.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);
        blocked.close();

        // A backend with no implementation on this platform is not a refusal to verify: the Turn
        // falls back to observation by path, exactly as it does with no observer bound at all.
        // Without this, Windows — where every export refuses — could never complete an edited Turn.
        rmSync(nested);
        mkdirSync(nested);
        writeFileSync(workspaceFile, 'after');
        const unsupported = new SqlitePersistenceClient(path);
        unsupported.setSealedPostImageObserver(() => {
          throw new SealedPostImageUnsupportedError('no backend on this platform');
        });
        expect(
          unsupported.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:04.000Z',
          }),
        ).toEqual([]);
        unsupported.close();

        // Root renamed away and replaced by a fresh directory of the same name: every path resolves
        // and the bytes match, and the session opens — but its identity comes from the descriptor it
        // pinned, so it no longer matches the identity the Saga was sealed against.
        renameSync(workspacePath, join(dirname(path), 'native-observed-moved'));
        mkdirSync(nested, { recursive: true });
        writeFileSync(workspaceFile, 'after');
        const replaced = new SqlitePersistenceClient(path);
        bindObserver(replaced);
        expect(
          replaced.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:05.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);
        replaced.close();
        persistence.close();
      },
    );

    artifactIt(
      'refuses a post-image whose Workspace root was replaced by a new directory',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = join(dirname(path), 'replaced-root');
        mkdirSync(workspacePath);
        bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
        const turn = persistence.startTurn(task.id, 'write into a root that gets swapped out');
        const workspaceFile = join(workspacePath, 'post-image.txt');
        writeFileSync(workspaceFile, 'before');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(dirname(path), 'replaced-root-artifacts'),
          quotaBytes: 4096,
        });
        const saga = await new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(workspaceFile, artifacts),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'replaced-root-lease'),
        ).apply({
          id: 'replaced-root-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'replaced-root-operation',
          plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
          createdAt: '2026-07-23T00:00:00.000Z',
        });

        // Every path still resolves and every parent is a real directory — but not the same one. The
        // post-image is byte-identical, so only the root's sealed identity separates the two trees.
        renameSync(workspacePath, join(dirname(path), 'moved-away-root'));
        mkdirSync(workspacePath);
        writeFileSync(workspaceFile, 'after');

        expect(readFileSync(workspaceFile, 'utf8')).toBe('after');
        expect(readVerifiablePostImage(workspaceFile)).not.toBeNull();
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:01.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);
        expect(() => persistence.completeTurn(task.id, turn.turnId, 'completed')).toThrow(
          AcceptanceEvidenceMissingError,
        );
        persistence.close();
      },
    );

    artifactIt('refuses a post-image whose parent directory became a symlink', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspacePath = dirname(path);
      bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
      const turn = persistence.startTurn(task.id, 'write inside a directory that gets swapped');
      const nested = join(workspacePath, 'nested');
      const decoy = join(workspacePath, 'decoy');
      mkdirSync(nested);
      mkdirSync(decoy);
      const workspaceFile = join(nested, 'post-image.txt');
      writeFileSync(workspaceFile, 'before');
      const artifacts = await EditArtifactStore.open({
        rootPath: join(workspacePath, 'parent-swap-artifacts'),
        quotaBytes: 4096,
      });
      const saga = await new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'parent-swap-lease'),
      ).apply({
        id: 'parent-swap-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'parent-swap-operation',
        plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
        createdAt: '2026-07-23T00:00:00.000Z',
      });

      // The decoy holds byte-identical contents, so the leaf's own `fstat`/`lstat` pair agrees with
      // the sealed post hash. Only re-resolving the parent chain tells the two directories apart.
      writeFileSync(join(decoy, 'post-image.txt'), 'after');
      rmSync(nested, { recursive: true });
      symlinkSync(decoy, nested);

      expect(readFileSync(workspaceFile, 'utf8')).toBe('after');
      expect(readVerifiablePostImage(workspaceFile)).toBeNull();
      expect(
        persistence.verifyCommittedEditSagaPostImages({
          taskId: task.id,
          turnId: turn.turnId,
          createdAt: '2026-07-23T00:00:01.000Z',
        }),
      ).toEqual([`verification:${saga.id}`]);
      expect(() => persistence.completeTurn(task.id, turn.turnId, 'completed')).toThrow(
        AcceptanceEvidenceMissingError,
      );
      persistence.close();
    });

    artifactIt(
      'compares the sealed post hash against bytes, so a lossy decode cannot stand in for it',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = dirname(path);
        bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
        const turn = persistence.startTurn(task.id, 'write a replacement character');
        const workspaceFile = join(workspacePath, 'replacement-character.txt');
        writeFileSync(workspaceFile, 'before');
        const artifacts = await EditArtifactStore.open({
          rootPath: join(workspacePath, 'replacement-character-artifacts'),
          quotaBytes: 4096,
        });
        const saga = await new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(workspaceFile, artifacts, 'before', '�'),
          artifacts,
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'replacement-character-lease'),
        ).apply({
          id: 'replacement-character-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'replacement-character-operation',
          plan: persistedEditPlan('before', '�', workspaceFile, workspaceFile),
          createdAt: '2026-07-23T00:00:00.000Z',
        });

        // A lone `0x80` decodes to the very U+FFFD the Saga committed, so a verification that
        // hashed the decoded string would accept these three bytes' worth of difference.
        writeFileSync(workspaceFile, Buffer.from([0x80]));
        expect(readFileSync(workspaceFile, 'utf8')).toBe('�');
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:01.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);

        // Appending to a verified post-image is a different file, not a longer prefix of one.
        writeFileSync(workspaceFile, Buffer.concat([Buffer.from('�'), Buffer.from('extra')]));
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:02.000Z',
          }),
        ).toEqual([`verification:${saga.id}`]);

        writeFileSync(workspaceFile, Buffer.from('�'));
        expect(
          persistence.verifyCommittedEditSagaPostImages({
            taskId: task.id,
            turnId: turn.turnId,
            createdAt: '2026-07-23T00:00:03.000Z',
          }),
        ).toEqual([]);
        persistence.close();
      },
    );

    describe('completion with edits that cannot be confirmed', () => {
      async function committedEdit(folder: string, bindNative = false) {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = join(dirname(path), 'gate-root');
        mkdirSync(join(workspacePath, folder), { recursive: true });
        const identity = currentWorkspaceRootIdentityDigest(workspacePath)!;
        const workspaceKey = bindMutationWorkspace(persistence, task.id, workspacePath, identity);
        const turn = persistence.startTurn(task.id, 'edit, then run commands');
        const { rootId } = persistence.readTurnWorkspaceSetForTask(task.id, turn.turnId)!.roots[0]!;
        const mutationBinding = {
          rootId,
          workspacePath,
          workspaceKey,
          rootIdentityDigest: identity,
        };
        const workspaceFile = join(workspacePath, folder, 'scratch.js');
        writeFileSync(workspaceFile, 'before');
        const artifacts = new PersistenceTestArtifacts();
        const apply = (id: string, from: string, to: string, boundary: EditEffectBoundary) =>
          new EditSagaExecutor(
            new PersistenceEditSagaStore(persistence),
            boundary,
            artifacts,
            undefined,
            new SqliteEditSagaLeaseGuard(persistence, `${id}-lease`),
          ).apply({
            id,
            taskId: task.id,
            turnId: turn.turnId,
            operationId: `${id}-operation`,
            plan: persistedEditPlan(from, to, workspaceFile, workspaceFile),
            mutationBinding,
            createdAt: '2026-07-23T00:00:00.000Z',
          });
        const saga = await apply(
          'gate-saga',
          'before',
          'after',
          fileBoundary(workspaceFile, artifacts),
        );
        if (bindNative) {
          const native = loadNativeSafeFs({
            addonPath: nativeSafeFsAddonPath(),
            ...(process.platform === 'win32' ? { lockDirectoryPath: dirname(path) } : {}),
          });
          persistence.setSealedPostImageObserver((root) => {
            const stat = lstatSync(root.workspacePath, { bigint: true });
            const session = native.openReadSession({
              rootId: root.rootId,
              workspacePath: root.workspacePath,
              rootDev: stat.dev.toString(),
              rootIno: stat.ino.toString(),
              workspaceKey: root.workspaceKey,
            });
            return {
              rootIdentityDigest: session.rootIdentityDigest,
              observe: (segments: readonly string[]) =>
                native.observeSealedPostImage(session, segments),
              close: () => native.closeReadSession(session),
            };
          });
        }
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, turn.turnId, stage);
        return { persistence, artifacts, apply, saga, task, turn, workspacePath, workspaceFile };
      }

      it('does not let a restored edit keep the Turn from completing', async () => {
        const f = await committedEdit('');
        try {
          const boundary = fileBoundary(f.workspaceFile, f.artifacts, 'after', 'again');
          const failed = await f.apply('restored-saga', 'after', 'again', {
            ...boundary,
            apply: () => Promise.reject(new Error('refused before writing')),
          });
          expect(failed.state).toBe('restored');
          const completion = f.persistence.completeTurnAndFinishGoal(
            f.task.id,
            f.turn.turnId,
            'completed',
          );
          expect(completion.event).toMatchObject({ state: 'completed' });
          expect(completion.unconfirmedEdits).toBeUndefined();
          // Skipped, not satisfied: nothing was recorded for the edit that never happened.
          expect(
            f.persistence
              .listEvidenceRecords(f.task.id, f.turn.turnId)
              .map(({ criterionId }) => criterionId)
              .sort(),
          ).toEqual(['edit-saga:gate-saga', 'verification:gate-saga']);
        } finally {
          f.persistence.close();
        }
      });

      it.each([false, true])(
        'completes after a command removed the folder an edit was in (native session: %s)',
        async (bindNative) => {
          const f = await committedEdit(join('.qa', 'run'), bindNative);
          try {
            rmSync(join(f.workspacePath, '.qa'), { recursive: true });
            const completion = f.persistence.completeTurnAndFinishGoal(
              f.task.id,
              f.turn.turnId,
              'completed',
            );
            expect(completion.unconfirmedEdits?.changed).toEqual([f.saga.id]);
          } finally {
            f.persistence.close();
          }
        },
      );

      it('completes after a command grew the edited file past the size an edit can write', async () => {
        const f = await committedEdit('', true);
        try {
          writeFileSync(f.workspaceFile, Buffer.alloc(1024 * 1024 + 1, 'a'));
          const completion = f.persistence.completeTurnAndFinishGoal(
            f.task.id,
            f.turn.turnId,
            'completed',
          );
          expect(completion.unconfirmedEdits?.changed).toEqual([f.saga.id]);
          expect(completion.event).toMatchObject({ diff: [{ status: 'external_drift' }] });
        } finally {
          f.persistence.close();
        }
      });

      it('records no evidence while a command is still running in the Workspace', async () => {
        const f = await committedEdit('');
        try {
          const completion = f.persistence.completeTurnAndFinishGoal(
            f.task.id,
            f.turn.turnId,
            'completed',
            undefined,
            undefined,
            undefined,
            true,
          );
          expect(completion.event).toMatchObject({ state: 'completed' });
          expect(completion.unconfirmedEdits).toEqual({ changed: [], unconfirmed: [f.saga.id] });
          expect(
            f.persistence
              .listEvidenceRecords(f.task.id, f.turn.turnId)
              .some(({ kind }) => kind === 'verification_passed'),
          ).toBe(false);
        } finally {
          f.persistence.close();
        }
      });

      it.each([false, true])(
        'still refuses when the Workspace root was replaced (command running: %s)',
        async (writersActive) => {
          const f = await committedEdit('');
          try {
            renameSync(f.workspacePath, `${f.workspacePath}-moved`);
            mkdirSync(f.workspacePath);
            writeFileSync(f.workspaceFile, 'after');
            expect(() =>
              f.persistence.completeTurnAndFinishGoal(
                f.task.id,
                f.turn.turnId,
                'completed',
                undefined,
                undefined,
                undefined,
                writersActive,
              ),
            ).toThrow(AcceptanceEvidenceMissingError);
          } finally {
            f.persistence.close();
          }
        },
      );

      it('still refuses while an edit is waiting for recovery', async () => {
        const f = await committedEdit('');
        try {
          const boundary = fileBoundary(f.workspaceFile, f.artifacts, 'after', 'again');
          await f
            .apply('stuck-saga', 'after', 'again', {
              ...boundary,
              apply: async (...input: Parameters<EditEffectBoundary['apply']>) => {
                await boundary.apply(...input);
                writeFileSync(f.workspaceFile, 'someone else');
                throw new Error('interrupted');
              },
            })
            .catch(() => undefined);
          expect(f.persistence.getEditSaga('stuck-saga').state).toBe('recovery_required');
          expect(() => f.persistence.completeTurn(f.task.id, f.turn.turnId, 'completed')).toThrow(
            AcceptanceEvidenceMissingError,
          );
        } finally {
          f.persistence.close();
        }
      });
    });

    // These pin the refusal contract the completion path depends on. The substitution race itself
    // (a path that turns into a symlink, fifo or huge file between two syscalls) is closed by
    // construction rather than by timing: every check below is made against the descriptor the
    // reader opened, so there is no second look at the path for a race to win.
    describe('post-image read for deterministic verification', () => {
      function scratchDirectory(name: string): string {
        const directory = realpathSync.native(mkdtempSync(join(tmpdir(), `sprint-coder-${name}-`)));
        cleanup.push(directory);
        return directory;
      }

      it('reads a regular post-image back as raw bytes within the ceiling', () => {
        const directory = scratchDirectory('post-image-regular');
        const file = join(directory, 'post-image.txt');
        writeFileSync(file, 'after\n');

        expect(readVerifiablePostImage(file)).toEqual(Buffer.from('after\n'));
        expect(readVerifiablePostImage(join(directory, 'never-written.txt'))).toBeNull();
        writeFileSync(join(directory, 'empty.txt'), '');
        expect(readVerifiablePostImage(join(directory, 'empty.txt'))).toEqual(Buffer.alloc(0));
        expect(readVerifiablePostImage(directory)).toBeNull();
      });

      it('returns the bytes on disk rather than a lossily decoded string', () => {
        const directory = scratchDirectory('post-image-bytes');
        const invalid = join(directory, 'invalid-utf8.txt');
        const replacement = join(directory, 'replacement-character.txt');
        // `0x80` is not valid UTF-8 and decodes to U+FFFD, the same string a post-image that really
        // contains U+FFFD decodes to. Only the raw bytes tell the two files apart.
        writeFileSync(invalid, Buffer.from([0x80]));
        writeFileSync(replacement, Buffer.from('�', 'utf8'));

        expect(readFileSync(invalid, 'utf8')).toBe(readFileSync(replacement, 'utf8'));
        expect(readVerifiablePostImage(invalid)).toEqual(Buffer.from([0x80]));
        expect(readVerifiablePostImage(invalid)).not.toEqual(readVerifiablePostImage(replacement));
      });

      artifactIt('refuses a post-image that another name still links to', () => {
        const directory = scratchDirectory('post-image-hardlink');
        const file = join(directory, 'post-image.txt');
        writeFileSync(file, 'after\n');
        linkSync(file, join(directory, 'second-name.txt'));

        expect(readVerifiablePostImage(file)).toBeNull();
      });

      artifactIt('refuses a post-image path that a symlink has replaced', () => {
        const directory = scratchDirectory('post-image-symlink');
        const file = join(directory, 'post-image.txt');
        const decoy = join(directory, 'decoy.txt');
        // Byte-identical to the post-image the Edit Saga committed: only `O_NOFOLLOW` separates
        // reading the file Main wrote from reading whatever was substituted for its path.
        writeFileSync(decoy, 'after\n');
        symlinkSync(decoy, file);

        expect(readFileSync(file, 'utf8')).toBe('after\n');
        expect(readVerifiablePostImage(file)).toBeNull();
      });

      it('refuses a post-image larger than the verification ceiling', () => {
        const directory = scratchDirectory('post-image-oversize');
        const file = join(directory, 'post-image.txt');
        // Written once and then trimmed to the ceiling rather than written twice: this shard
        // already runs eight Electron ABI bridge children beside each other, and the multi-megabyte
        // temp writes are the one part of these tests with a footprint worth keeping small.
        writeFileSync(file, Buffer.alloc(MAX_VERIFIABLE_POST_IMAGE_BYTES + 1, 0x61));
        expect(readVerifiablePostImage(file)).toBeNull();

        truncateSync(file, MAX_VERIFIABLE_POST_IMAGE_BYTES);
        expect(readVerifiablePostImage(file)?.length).toBe(MAX_VERIFIABLE_POST_IMAGE_BYTES);
      });

      // `open` on a fifo with no writer blocks forever unless `O_NONBLOCK` is set, and it would
      // block Main synchronously inside the completion path. Dropping that flag fails this as a
      // timeout rather than as a wrong answer, which is why the case is worth its own test.
      artifactIt(
        'refuses a fifo without blocking the completion path',
        () => {
          const directory = scratchDirectory('post-image-fifo');
          const file = join(directory, 'post-image.txt');
          execFileSync('mkfifo', [file]);

          expect(readVerifiablePostImage(file)).toBeNull();
        },
        10_000,
      );
    });

    artifactIt('does not infer mkdir ancestry from unsealed original path spellings', async () => {
      const { persistence, path } = createPersistence();
      const rootId = randomUUID();
      const workspacePath = join(dirname(path), 'mkdir-spelling-root');
      const directoryPath = join(workspacePath, 'actual-parent');
      const siblingPath = join(workspacePath, 'actual-sibling');
      const workspaceFile = join(siblingPath, 'file.txt');
      mkdirSync(workspacePath, { recursive: true });
      const rootIdentityDigest = currentWorkspaceRootIdentityDigest(workspacePath)!;
      const workspaceKey = mutationWorkspaceKey(workspacePath, rootIdentityDigest);
      const project = persistence.createProject({
        name: 'mkdir spelling verification',
        folders: [
          {
            id: rootId,
            path: workspacePath,
            canonicalPath: workspacePath,
            label: 'mkdir-spelling-root',
            role: 'primary',
            workspaceKey,
            rootIdentityDigest,
          },
        ],
      });
      const task = persistence.createTask('do not trust path spelling', false, project.id);
      const turn = persistence.startTurn(task.id, 'verify only canonical descendants');
      const artifacts = await EditArtifactStore.open({
        rootPath: join(dirname(path), 'mkdir-spelling-artifacts'),
        quotaBytes: 4096,
      });
      const store = new PersistenceEditSagaStore(persistence);
      const binding = { rootId, workspacePath, workspaceKey, rootIdentityDigest };
      const directorySaga = await new EditSagaExecutor(
        store,
        directoryBoundary(directoryPath),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'mkdir-spelling-directory-lease'),
      ).apply({
        id: 'mkdir-spelling-directory-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'mkdir-spelling-directory-operation',
        plan: persistedMkdirPlan('virtual/parent', directoryPath),
        mutationBinding: binding,
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      mkdirSync(siblingPath);
      writeFileSync(workspaceFile, 'before');
      const fileSaga = await new EditSagaExecutor(
        store,
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'mkdir-spelling-file-lease'),
      ).apply({
        id: 'mkdir-spelling-file-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'mkdir-spelling-file-operation',
        plan: persistedEditPlan('before', 'after', 'virtual/parent/file.txt', workspaceFile),
        mutationBinding: binding,
        createdAt: new Date(Date.parse(directorySaga.updatedAt) + 1_000).toISOString(),
      });

      expect(
        persistence.recordWorkspaceReadVerification({
          taskId: task.id,
          turnId: turn.turnId,
          rootId,
          path: 'virtual/parent/file.txt',
          content: 'after',
          createdAt: new Date(Date.parse(fileSaga.updatedAt) + 1_000).toISOString(),
        }),
      ).toMatchObject({ sagaId: fileSaga.id, decision: 'complete' });
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .filter(({ kind }) => kind === 'verification_passed')
          .map(({ criterionId }) => criterionId),
      ).toEqual(['verification:mkdir-spelling-file-saga']);
      persistence.close();
    });

    it('persists the Acceptance Contract and refuses completion before edit evidence exists', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'edit with evidence');
      expect(persistence.getAcceptanceContract(task.id, turn.turnId)).toMatchObject({
        revision: 1,
        taskKind: 'answer',
        profile: 'quick',
        criteria: [],
      });

      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'acceptance-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'acceptance-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );

      expect(persistence.getAcceptanceContract(task.id, turn.turnId)).toMatchObject({
        revision: 2,
        taskKind: 'edit',
        profile: 'standard',
        criteria: expect.arrayContaining([
          expect.objectContaining({
            id: `edit-saga:${saga.id}`,
            evidenceKind: 'edit_saga_committed',
            subjectDigest: saga.planDigest,
          }),
          expect.objectContaining({
            id: `verification:${saga.id}`,
            evidenceKind: 'verification_passed',
            subjectDigest: saga.planDigest,
          }),
        ]),
      });
      expect(persistence.listEvidenceRecords(task.id, turn.turnId)).toEqual([]);
      expect(() => persistence.completeTurn(task.id, turn.turnId, 'completed')).toThrow(
        AcceptanceEvidenceMissingError,
      );
      persistence.close();

      const legacy = new Database(path);
      const row = legacy
        .prepare(
          'SELECT snapshot_json FROM acceptance_contracts WHERE turn_id = ? AND revision = 2',
        )
        .get(turn.turnId) as { snapshot_json: string };
      const snapshot = JSON.parse(row.snapshot_json) as {
        digest: string;
        criteria: { id: string }[];
        [key: string]: unknown;
      };
      const { digest: _digest, ...facts } = snapshot;
      facts.criteria = snapshot.criteria.filter(
        (criterion) => criterion.id !== `verification:${saga.id}`,
      );
      const digest = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
      legacy
        .prepare(
          `UPDATE acceptance_contracts SET digest = ?, snapshot_json = ?
           WHERE turn_id = ? AND revision = 2`,
        )
        .run(digest, JSON.stringify({ ...facts, digest }), turn.turnId);
      legacy.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getAcceptanceContract(task.id, turn.turnId)).toMatchObject({
        revision: 3,
        criteria: expect.arrayContaining([
          expect.objectContaining({ id: `verification:${saga.id}` }),
        ]),
      });
      reopened.close();
    });

    artifactIt('does not treat an exit-zero command as Edit Saga assurance evidence', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspacePath = dirname(path);
      bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
      const turn = persistence.startTurn(task.id, 'keep command success as process evidence');
      const workspaceFile = join(workspacePath, 'command-is-not-assurance.txt');
      writeFileSync(workspaceFile, 'before');
      const artifacts = await EditArtifactStore.open({
        rootPath: join(workspacePath, 'command-is-not-assurance-artifacts'),
        quotaBytes: 4096,
      });
      await new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        fileBoundary(workspaceFile, artifacts),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'command-is-not-assurance-lease'),
      ).apply({
        id: 'command-is-not-assurance-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'command-is-not-assurance-operation',
        plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
        createdAt: '2026-07-23T00:00:00.000Z',
      });

      const commandSpec = createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'd'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: workspacePath, identityDigest: 'e'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      });
      persistence.prepareCommand({
        id: 'ordinary-exit-zero-command',
        taskId: task.id,
        turnId: turn.turnId,
        callId: 'ordinary-exit-zero-call',
        spec: commandSpec,
        purpose: 'record process success without creating assurance authority',
        risk: 'high',
        createdAt: '2099-07-23T00:00:01.000Z',
      });
      persistence.beginCommand('ordinary-exit-zero-command');
      persistence.startCommand({
        commandId: 'ordinary-exit-zero-command',
        pid: 123,
        processStartTime: 'ordinary-exit-zero-process',
        startedAt: '2099-07-23T00:00:01.100Z',
      });
      persistence.completeCommand({
        commandId: 'ordinary-exit-zero-command',
        state: 'exited',
        exitCode: 0,
        signal: null,
        outputBytes: 0,
        truncated: false,
        finishedAt: '2099-07-23T00:00:01.200Z',
      });

      // Exit 0 is process evidence. It creates no Assurance evidence of its own, and it never has.
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .some(({ kind }) => kind === 'verification_passed'),
      ).toBe(false);

      // What the command cannot do is stand in for the post-image. Take the file the Saga committed
      // away and the edit stays unverified, however cleanly the command exited — the only thing that
      // can close the criterion is Main reading those bytes back.
      rmSync(workspaceFile);
      expect(
        persistence.verifyCommittedEditSagaPostImages({
          taskId: task.id,
          turnId: turn.turnId,
          createdAt: '2099-07-23T00:00:01.300Z',
        }),
      ).toEqual(['verification:command-is-not-assurance-saga']);

      // Restored, the Turn completes on Main's own read, and the evidence names the assurance
      // controller as its producer rather than anything the command did.
      writeFileSync(workspaceFile, 'after');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
        state: 'completed',
      });
      expect(
        persistence
          .listEvidenceRecords(task.id, turn.turnId)
          .filter(({ kind }) => kind === 'verification_passed')
          .map(({ criterionId, producer }) => ({ criterionId, producer })),
      ).toEqual([
        {
          criterionId: 'verification:command-is-not-assurance-saga',
          producer: 'assurance-controller',
        },
      ]);
      persistence.close();
    });

    it('rejects a persisted Edit plan whose sealed operation payload was modified', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'tamper test');
      persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'tamper-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'tamper-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      persistence.close();
      const raw = new Database(path);
      const row = raw
        .prepare('SELECT snapshot_json FROM edit_sagas WHERE id = ?')
        .get('tamper-saga') as {
        snapshot_json: string;
      };
      const snapshot = JSON.parse(row.snapshot_json) as {
        steps: { operation: { canonicalPath: string } }[];
      };
      snapshot.steps[0]!.operation.canonicalPath = '/outside/modified.ts';
      raw
        .prepare('UPDATE edit_sagas SET snapshot_json = ? WHERE id = ?')
        .run(JSON.stringify(snapshot), 'tamper-saga');
      raw.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(() => reopened.getEditSaga('tamper-saga')).toThrow('journal digest mismatch');
      reopened.close();
    });

    it('reconciles a crash-unknown Edit effect from the durable journal without replay', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'edit then crash');
      let content = 'before';
      let applyCount = 0;
      const boundary: EditEffectBoundary = {
        async apply() {
          applyCount += 1;
          content = 'after';
          return persistedObservation('after', 'post-identity');
        },
        async observe() {
          return content === 'before'
            ? {
                state: 'pre' as const,
                observation: persistedObservation('before', 'pre-identity'),
              }
            : content === 'after'
              ? {
                  state: 'post' as const,
                  observation: persistedObservation('after', 'post-identity'),
                }
              : {
                  state: 'drift' as const,
                  observation: persistedObservation(content, 'drift-identity'),
                };
        },
        async restore() {
          content = 'before';
          return persistedObservation('before', 'restored-identity');
        },
      };
      const request = {
        id: 'crash-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'crash-operation',
        plan: persistedEditPlan(),
        createdAt: '2026-07-23T00:00:00.000Z',
      } as const;
      const artifacts = new PersistenceTestArtifacts();
      await expect(
        new EditSagaExecutor(new PersistenceEditSagaStore(persistence), boundary, artifacts, {
          hit(point) {
            if (point.kind === 'afterEffectBeforeJournal') throw new EditSagaCrashError('crash');
          },
        }).apply(request),
      ).rejects.toBeInstanceOf(EditSagaCrashError);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      const recovered = await new EditSagaExecutor(
        new PersistenceEditSagaStore(reopened),
        boundary,
        artifacts,
      ).recover('crash-saga');
      expect(recovered.state).toBe('recovery_required');
      expect(content).toBe('after');
      expect(applyCount).toBe(1);
      reopened.close();
    });

    artifactIt('reopens real artifacts and a real file before compensating a restart', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'durable artifact restart');
      const workspaceFile = join(dirname(path), 'workspace.txt');
      const artifactRoot = join(dirname(path), 'edit-artifacts');
      writeFileSync(workspaceFile, 'before');
      const artifacts = await EditArtifactStore.open({
        rootPath: artifactRoot,
        quotaBytes: 4096,
      });
      const boundary = fileBoundary(workspaceFile, artifacts);
      const request = {
        id: 'disk-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'disk-operation',
        plan: persistedEditPlan(),
        createdAt: '2026-07-23T00:00:00.000Z',
      } as const;
      await expect(
        new EditSagaExecutor(new PersistenceEditSagaStore(persistence), boundary, artifacts, {
          hit(point) {
            if (point.kind === 'beforeFinalize') throw new EditSagaCrashError('restart');
          },
        }).apply(request),
      ).rejects.toBeInstanceOf(EditSagaCrashError);
      expect(readFileSync(workspaceFile, 'utf8')).toBe('after');
      persistence.close();

      const reopenedPersistence = new SqlitePersistenceClient(path);
      const reopenedArtifacts = await EditArtifactStore.open({
        rootPath: artifactRoot,
        quotaBytes: 4096,
      });
      const recovered = await new EditSagaExecutor(
        new PersistenceEditSagaStore(reopenedPersistence),
        fileBoundary(workspaceFile, reopenedArtifacts),
        reopenedArtifacts,
      ).reconcileAll();
      expect(recovered).toEqual([expect.objectContaining({ id: 'disk-saga', state: 'restored' })]);
      expect(readFileSync(workspaceFile, 'utf8')).toBe('before');
      expect(
        await new EditSagaExecutor(
          new PersistenceEditSagaStore(reopenedPersistence),
          fileBoundary(workspaceFile, reopenedArtifacts),
          reopenedArtifacts,
        ).reconcileAll(),
      ).toEqual([]);
      reopenedPersistence.close();
    });

    artifactIt('retries durable terminal artifact cleanup after restart', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspacePath = dirname(path);
      bindMutationWorkspace(persistence, task.id, workspacePath, 'c'.repeat(64));
      const turn = persistence.startTurn(task.id, 'terminal cleanup restart');
      const workspaceFile = join(dirname(path), 'cleanup-workspace.txt');
      const artifactRoot = join(dirname(path), 'cleanup-artifacts');
      writeFileSync(workspaceFile, 'before');
      const artifacts = await EditArtifactStore.open({
        rootPath: artifactRoot,
        quotaBytes: 4096,
      });
      await expect(
        new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          fileBoundary(workspaceFile, artifacts),
          artifacts,
          {
            hit(point) {
              if (point.kind === 'afterTerminalBeforeCleanup')
                throw new EditSagaCrashError('terminal cleanup crash');
            },
          },
          new SqliteEditSagaLeaseGuard(persistence, 'cleanup-saga-lease'),
        ).apply({
          id: 'cleanup-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'cleanup-operation',
          // The sealed path has to be the file the boundary actually writes: the completion gate
          // re-reads each committed Saga's post-image, so a plan naming a path that was never
          // touched can no longer reach `completed` on a manually recorded Assurance round alone.
          plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
          createdAt: '2026-07-23T00:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(EditSagaCrashError);
      expect(persistence.getEditSaga('cleanup-saga')).toMatchObject({
        state: 'committed',
        artifactCleanupPending: true,
      });
      expect(persistence.listEvidenceRecords(task.id, turn.turnId)).toEqual([
        expect.objectContaining({
          criterionId: 'edit-saga:cleanup-saga',
          kind: 'edit_saga_committed',
          trust: 'main-observed',
        }),
      ]);
      expect(
        persistence.recordAssuranceVerification({
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: 'cleanup-saga',
          outcome: 'failed',
          failureClass: 'infrastructure',
          createdAt: '2026-07-23T00:00:03.000Z',
        }),
      ).toMatchObject({ decision: 'retry_verification', repairRoundsUsed: 0 });
      expect(
        persistence.recordAssuranceVerification({
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: 'cleanup-saga',
          outcome: 'failed',
          failureClass: 'verification',
          createdAt: '2026-07-23T00:00:04.000Z',
        }),
      ).toMatchObject({ decision: 'repair', repairRoundsUsed: 1 });
      expect(
        persistence.recordAssuranceVerification({
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: 'cleanup-saga',
          outcome: 'passed',
          failureClass: null,
          createdAt: '2099-07-23T00:00:05.300Z',
        }),
      ).toMatchObject({ decision: 'complete', repairRoundsUsed: 1 });
      expect(persistence.listAssuranceRounds(task.id, turn.turnId, 'cleanup-saga')).toHaveLength(3);
      expect(persistence.listEvidenceRecords(task.id, turn.turnId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            criterionId: 'verification:cleanup-saga',
            kind: 'verification_passed',
            producer: 'assurance-controller',
          }),
        ]),
      );
      persistence.changeStage(task.id, turn.turnId, 'understanding');
      persistence.changeStage(task.id, turn.turnId, 'planning');
      persistence.changeStage(task.id, turn.turnId, 'executing');
      persistence.changeStage(task.id, turn.turnId, 'synthesizing');
      expect(() => persistence.completeTurn(task.id, turn.turnId, 'completed')).not.toThrow();
      persistence.close();

      const reopenedPersistence = new SqlitePersistenceClient(path);
      const reopenedArtifacts = await EditArtifactStore.open({
        rootPath: artifactRoot,
        quotaBytes: 4096,
      });
      const reconciled = await new EditSagaExecutor(
        new PersistenceEditSagaStore(reopenedPersistence),
        fileBoundary(workspaceFile, reopenedArtifacts),
        reopenedArtifacts,
      ).reconcileAll();
      expect(reconciled).toEqual([
        expect.objectContaining({ state: 'committed', artifactCleanupPending: false }),
      ]);
      expect(readFileSync(workspaceFile, 'utf8')).toBe('after');
      expect(await import('node:fs/promises').then(({ readdir }) => readdir(artifactRoot))).toEqual(
        [],
      );
      reopenedPersistence.close();
    });

    it('fences concurrent workspace mutation leases across SQLite clients', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/shared',
        'a'.repeat(64),
      );
      const turn = persistence.startTurn(task.id, 'lease test');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'lease-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'lease-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const base = {
        workspaceKey,
        rootIdentityDigest: 'a'.repeat(64),
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward' as const,
        policyEpoch: 0,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:01:01.000Z',
      };
      const first = persistence.acquireMutationLease({ ...base, holderInstanceId: 'instance-a' });
      const secondClient = new SqlitePersistenceClient(path);
      expect(() =>
        secondClient.acquireMutationLease({ ...base, holderInstanceId: 'instance-b' }),
      ).toThrow(MutationLeaseBusyError);
      persistence.releaseMutationLease(first, '2026-07-23T00:00:02.000Z');

      const second = secondClient.acquireMutationLease({
        ...base,
        holderInstanceId: 'instance-b',
        now: '2026-07-23T00:00:03.000Z',
        expiresAt: '2026-07-23T00:01:03.000Z',
      });
      expect(second.fence).toBeGreaterThan(first.fence);
      expect(() => persistence.releaseMutationLease(first, '2026-07-23T00:00:04.000Z')).toThrow(
        MutationLeaseStaleError,
      );
      secondClient.releaseMutationLease(second, '2026-07-23T00:00:05.000Z');
      secondClient.close();
      persistence.close();
    });

    it('allows only one concurrent Edit Saga executor to reach the effect boundary', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '9'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/executor',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'executor fence');
      const request = {
        id: 'executor-fence-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'executor-fence-operation',
        plan: persistedEditPlan(),
        mutationBinding: { workspaceKey, rootIdentityDigest },
        createdAt: '2026-07-23T00:00:00.000Z',
      } as const;
      const artifacts = new PersistenceTestArtifacts();
      persistence.prepareEditSaga(await stageEditSagaRequest(request, artifacts));
      const secondClient = new SqlitePersistenceClient(path);
      let effectCount = 0;
      let releaseEffect!: () => void;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const effectGate = new Promise<void>((resolve) => {
        releaseEffect = resolve;
      });
      const post = persistedObservation('after', `file:${editHash('after')}`);
      const boundary: EditEffectBoundary = {
        async apply(_step, lease) {
          expect(lease).not.toBeNull();
          effectCount += 1;
          signalStarted();
          await effectGate;
          return post;
        },
        async observe(_step, lease) {
          expect(lease).not.toBeNull();
          return { state: 'post', observation: post };
        },
        async restore(_step, _expected, lease) {
          expect(lease).not.toBeNull();
          return persistedObservation('before', `file:${editHash('before')}`);
        },
      };
      const now = () => new Date('2026-07-23T00:00:01.000Z');
      const firstExecutor = new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        boundary,
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'executor-a', now),
      );
      const secondExecutor = new EditSagaExecutor(
        new PersistenceEditSagaStore(secondClient),
        boundary,
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(secondClient, 'executor-b', now),
      );
      const first = firstExecutor.apply(request);
      await started;
      await expect(secondExecutor.apply(request)).rejects.toBeInstanceOf(MutationLeaseBusyError);
      expect(effectCount).toBe(1);
      releaseEffect();
      await expect(first).resolves.toMatchObject({ state: 'committed' });
      expect(effectCount).toBe(1);
      secondClient.close();
      persistence.close();
    });

    it('renews the mutation lease while a healthy Edit effect runs beyond its TTL', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-23T00:00:00.000Z'));
      try {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const rootIdentityDigest = '7'.repeat(64);
        const workspaceKey = bindMutationWorkspace(
          persistence,
          task.id,
          '/workspace/slow-effect',
          rootIdentityDigest,
        );
        const turn = persistence.startTurn(task.id, 'slow healthy edit');
        const request = {
          id: 'slow-effect-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'slow-effect-operation',
          plan: persistedEditPlan(),
          mutationBinding: { workspaceKey, rootIdentityDigest },
          createdAt: new Date().toISOString(),
        } as const;
        const post = persistedObservation('after', `file:${editHash('after')}`);
        const observedLeaseRevisions: number[] = [];
        const boundary: EditEffectBoundary = {
          async apply(_step, lease) {
            observedLeaseRevisions.push(
              ((lease as EditSagaLeaseAccess).current() as MutationLeaseToken).revision,
            );
            await new Promise<void>((resolve) => setTimeout(resolve, 61_000));
            return post;
          },
          async observe(_step, lease) {
            observedLeaseRevisions.push(
              ((lease as EditSagaLeaseAccess).current() as MutationLeaseToken).revision,
            );
            return { state: 'post', observation: post };
          },
          async restore() {
            return persistedObservation('before', `file:${editHash('before')}`);
          },
        };
        const renew = vi.spyOn(persistence, 'renewMutationLease');
        const applying = new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          boundary,
          new PersistenceTestArtifacts(),
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'slow-effect-instance'),
        ).apply(request);

        await vi.advanceTimersByTimeAsync(61_000);

        await expect(applying).resolves.toMatchObject({ state: 'committed' });
        expect(observedLeaseRevisions).toHaveLength(2);
        expect(observedLeaseRevisions[1]).toBeGreaterThan(observedLeaseRevisions[0]!);
        expect(renew).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(61_000);
        expect(renew).toHaveBeenCalledTimes(3);
        const inspection = new Database(path, { readonly: true });
        expect(
          inspection
            .prepare(
              'SELECT state, quarantine_reason FROM workspace_mutation_state WHERE workspace_key = ?',
            )
            .get(workspaceKey),
        ).toEqual({ state: 'idle', quarantine_reason: null });
        inspection.close();
        persistence.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails closed when heartbeat renewal detects a policy change during an effect', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-23T00:00:00.000Z'));
      try {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const rootIdentityDigest = '6'.repeat(64);
        const workspaceKey = bindMutationWorkspace(
          persistence,
          task.id,
          '/workspace/renewal-policy-change',
          rootIdentityDigest,
        );
        const turn = persistence.startTurn(task.id, 'policy changes during effect');
        const request = {
          id: 'renewal-policy-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'renewal-policy-operation',
          plan: persistedEditPlan(),
          mutationBinding: { workspaceKey, rootIdentityDigest },
          createdAt: new Date().toISOString(),
        } as const;
        const post = persistedObservation('after', `file:${editHash('after')}`);
        const boundary: EditEffectBoundary = {
          async apply() {
            await new Promise<void>((resolve) => setTimeout(resolve, 21_000));
            return post;
          },
          async observe() {
            return { state: 'post', observation: post };
          },
          async restore() {
            return persistedObservation('before', `file:${editHash('before')}`);
          },
        };
        const applying = new EditSagaExecutor(
          new PersistenceEditSagaStore(persistence),
          boundary,
          new PersistenceTestArtifacts(),
          undefined,
          new SqliteEditSagaLeaseGuard(persistence, 'renewal-policy-instance'),
        ).apply(request);
        const outcome = applying.then(
          () => null,
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        persistence.setAccessPreset(task.id, 'auto');
        await vi.advanceTimersByTimeAsync(11_000);

        expect(await outcome).toBeInstanceOf(MutationLeaseStaleError);
        expect(persistence.getEditSaga(request.id)).toMatchObject({
          state: 'applying',
          steps: [expect.objectContaining({ state: 'effect_pending', postObservation: null })],
        });
        const inspection = new Database(path, { readonly: true });
        expect(
          inspection
            .prepare(
              'SELECT state, quarantine_reason FROM workspace_mutation_state WHERE workspace_key = ?',
            )
            .get(workspaceKey),
        ).toEqual({ state: 'quarantined', quarantine_reason: 'policy_epoch_changed' });
        inspection.close();
        persistence.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not publish an effect result after its lease is fenced', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '8'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/fenced-result',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'fenced result');
      const request = {
        id: 'fenced-result-saga',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'fenced-result-operation',
        plan: persistedEditPlan(),
        mutationBinding: { workspaceKey, rootIdentityDigest },
        createdAt: new Date().toISOString(),
      } as const;
      let releaseEffect!: () => void;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseEffect = resolve;
      });
      const post = persistedObservation('after', `file:${editHash('after')}`);
      const boundary: EditEffectBoundary = {
        async apply() {
          signalStarted();
          await gate;
          return post;
        },
        async observe() {
          return { state: 'post', observation: post };
        },
        async restore() {
          return persistedObservation('before', `file:${editHash('before')}`);
        },
      };
      const artifacts = new PersistenceTestArtifacts();
      const executor = new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        boundary,
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'fenced-result-instance'),
      );
      const applying = executor.apply(request);
      await started;
      persistence.setAccessPreset(task.id, 'auto');
      releaseEffect();
      await expect(applying).rejects.toBeInstanceOf(MutationLeaseStaleError);
      expect(persistence.getEditSaga(request.id)).toMatchObject({
        state: 'applying',
        steps: [expect.objectContaining({ state: 'effect_pending', postObservation: null })],
      });
      persistence.close();
    });

    it('keeps lease bindings isolated for parallel Sagas sharing one persistence store', async () => {
      const { persistence } = createPersistence();
      const taskA = persistence.createTask();
      const taskB = persistence.createTask();
      const rootA = 'a'.repeat(64);
      const rootB = 'b'.repeat(64);
      const workspaceA = bindMutationWorkspace(persistence, taskA.id, '/parallel/a', rootA);
      const workspaceB = bindMutationWorkspace(persistence, taskB.id, '/parallel/b', rootB);
      const turnA = persistence.startTurn(taskA.id, 'parallel a');
      const turnB = persistence.startTurn(taskB.id, 'parallel b');
      const requestA = {
        id: 'parallel-saga-a',
        taskId: taskA.id,
        turnId: turnA.turnId,
        operationId: 'parallel-operation-a',
        plan: persistedEditPlan('before-a', 'after-a'),
        mutationBinding: { workspaceKey: workspaceA, rootIdentityDigest: rootA },
        createdAt: new Date().toISOString(),
      } as const;
      const requestB = {
        id: 'parallel-saga-b',
        taskId: taskB.id,
        turnId: turnB.turnId,
        operationId: 'parallel-operation-b',
        plan: persistedEditPlan('before-b', 'after-b'),
        mutationBinding: { workspaceKey: workspaceB, rootIdentityDigest: rootB },
        createdAt: new Date().toISOString(),
      } as const;
      const releases = new Map<string, () => void>();
      const started = new Set<string>();
      let signalBoth!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        signalBoth = resolve;
      });
      const boundary: EditEffectBoundary = {
        async apply(step) {
          const id = step.operation.postHash!;
          started.add(id);
          if (started.size === 2) signalBoth();
          await new Promise<void>((resolve) => releases.set(id, resolve));
          const value = id === editHash('after-a') ? 'after-a' : 'after-b';
          return persistedObservation(value, `file:${editHash(value)}`);
        },
        async observe(step) {
          const value = step.operation.postHash === editHash('after-a') ? 'after-a' : 'after-b';
          return {
            state: 'post',
            observation: persistedObservation(value, `file:${editHash(value)}`),
          };
        },
        async restore(step) {
          const value = step.operation.preHash === editHash('before-a') ? 'before-a' : 'before-b';
          return persistedObservation(value, `file:${editHash(value)}`);
        },
      };
      const store = new PersistenceEditSagaStore(persistence);
      const artifacts = new PersistenceTestArtifacts();
      const first = new EditSagaExecutor(
        store,
        boundary,
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'parallel-instance-a'),
      ).apply(requestA);
      const second = new EditSagaExecutor(
        store,
        boundary,
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'parallel-instance-b'),
      ).apply(requestB);
      await bothStarted;
      releases.get(editHash('after-a'))!();
      await expect(first).resolves.toMatchObject({ state: 'committed' });
      releases.get(editHash('after-b'))!();
      await expect(second).resolves.toMatchObject({ state: 'committed' });
      persistence.close();
    });

    it('durably stages a lease-bound Native mutation intent before the Saga effect', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '8'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'journal native mutation');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'native-intent-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'native-intent-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const token = persistence.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest,
        holderInstanceId: 'native-intent-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: saga.policyEpoch,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:01:01.000Z',
      });
      const seed = persistedNativeIntentSeed(saga, token);
      const untrustedPersistence = new SqlitePersistenceClient(path);
      expect(() =>
        untrustedPersistence.prepareNativeMutationIntent(seed, token, '2026-07-23T00:00:01.000Z'),
      ).toThrow(MutationLeaseStaleError);
      untrustedPersistence.close();
      const { version: _version, seedDigest: _seedDigest, ...seedInput } = seed;
      expect(() =>
        persistence.prepareNativeMutationIntent(
          createNativeMutationIntentSeed({
            ...seedInput,
            sourceSegments: ['src', 'other.ts'],
          }),
          token,
          '2026-07-23T00:00:01.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      expect(() =>
        persistence.prepareNativeMutationIntent(
          createNativeMutationIntentSeed({
            ...seedInput,
            artifact: { ...seed.artifact!, contentHash: '0'.repeat(64) },
          }),
          token,
          '2026-07-23T00:00:01.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      let intent = persistence.prepareNativeMutationIntent(seed, token, '2026-07-23T00:00:01.000Z');
      expect(
        persistence.prepareNativeMutationIntent(seed, token, '2026-07-23T00:00:01.000Z'),
      ).toEqual(intent);
      const concurrent = new SqlitePersistenceClient(path, verifyTestNativeSession);
      expect(
        concurrent.prepareNativeMutationIntent(seed, token, '2026-07-23T00:00:01.000Z'),
      ).toEqual(intent);
      expect(() =>
        concurrent.prepareNativeMutationIntent(
          createNativeMutationIntentSeed({
            ...seedInput,
            expectedSource: {
              ...seed.expectedSource,
              identityDigest: 'f'.repeat(64),
            } as NativeMutationRevision,
          }),
          token,
          '2026-07-23T00:00:01.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      expect(intent).toMatchObject({
        state: 'planned',
        leaseFence: String(token.fence),
        temp: { role: 'post_temp' },
      });
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection
          .prepare('SELECT state, snapshot_json FROM native_mutation_intents WHERE id = ?')
          .get(intent.id),
      ).toMatchObject({ state: 'planned', snapshot_json: expect.not.stringContaining('before') });
      inspection.close();

      intent = persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        token,
        '2026-07-23T00:00:01.100Z',
        seed.nativeSessionId,
        { state: 'aux_pending' },
      );
      expect(
        concurrent.updateNativeMutationIntent(
          intent.id,
          0,
          token,
          '2026-07-23T00:00:01.100Z',
          seed.nativeSessionId,
          { state: 'aux_pending' },
        ),
      ).toEqual(intent);
      expect(() =>
        concurrent.updateNativeMutationIntent(
          intent.id,
          0,
          token,
          '2026-07-23T00:00:01.100Z',
          seed.nativeSessionId,
          { state: 'effect_pending' },
        ),
      ).toThrow(OperationConflictError);
      const renewed = persistence.renewMutationLease(
        token,
        '2026-07-23T00:00:01.500Z',
        '2026-07-23T00:01:01.500Z',
      );
      const staged: NativeMutationRevision = {
        state: 'present',
        identityDigest: '9'.repeat(64),
        contentHash: intent.temp!.expectedContentHash,
        size: intent.temp!.expectedSize,
        mode: 0o100600,
        nlink: 1,
      };
      expect(() =>
        persistence.updateNativeMutationIntent(
          intent.id,
          intent.revision,
          token,
          '2026-07-23T00:00:01.600Z',
          seed.nativeSessionId,
          { state: 'aux_observed', auxObservation: staged },
        ),
      ).toThrow(MutationLeaseStaleError);
      intent = persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        renewed,
        '2026-07-23T00:00:01.600Z',
        seed.nativeSessionId,
        { state: 'aux_observed', auxObservation: staged },
      );
      intent = persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        renewed,
        '2026-07-23T00:00:01.700Z',
        seed.nativeSessionId,
        { state: 'effect_pending' },
      );
      expect(persistence.getEditSaga(saga.id)).toMatchObject({
        state: 'applying',
        steps: [expect.objectContaining({ state: 'effect_pending' })],
      });
      expect(persistence.listRecoverableNativeMutationIntents()).toEqual([intent]);

      intent = persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        renewed,
        '2026-07-23T00:00:01.800Z',
        seed.nativeSessionId,
        {
          state: 'effect_observed',
          effectObservation: {
            source: staged,
            destination: { state: 'absent' },
            auxiliary: seed.expectedSource,
          },
        },
      );
      expect(persistence.getEditSaga(saga.id)).toMatchObject({
        state: 'applying',
        steps: [expect.objectContaining({ state: 'effect_observed' })],
      });
      const originalStep = saga.steps[0]!;
      let compensation = persistence.prepareNativeMutationIntent(
        createNativeMutationIntentSeed({
          ...seedInput,
          id: 'native-intent-compensation-1',
          direction: 'compensation',
          artifact: {
            artifactId: originalStep.operation.preArtifact!.artifactId,
            contentHash: originalStep.operation.preArtifact!.contentHash,
            size: originalStep.operation.preArtifact!.size,
            expectedMode: originalStep.operation.preRevision!.mode,
          },
          expectedSource: staged,
          createdAt: '2026-07-23T00:00:02.000Z',
        }),
        renewed,
        '2026-07-23T00:00:02.000Z',
      );
      compensation = persistence.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        renewed,
        '2026-07-23T00:00:02.100Z',
        compensation.nativeSessionId,
        { state: 'aux_pending' },
      );
      compensation = persistence.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        renewed,
        '2026-07-23T00:00:02.200Z',
        compensation.nativeSessionId,
        {
          state: 'aux_observed',
          auxObservation: {
            ...staged,
            identityDigest: 'a'.repeat(64),
            contentHash: compensation.temp!.expectedContentHash,
            size: compensation.temp!.expectedSize,
          },
        },
      );
      compensation = persistence.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        renewed,
        '2026-07-23T00:00:02.300Z',
        compensation.nativeSessionId,
        { state: 'effect_pending' },
      );
      expect(persistence.getEditSaga(saga.id)).toMatchObject({
        state: 'compensating',
        steps: [expect.objectContaining({ state: 'compensation_pending' })],
      });
      expect(persistence.listRecoverableNativeMutationIntents()).toEqual([intent, compensation]);
      concurrent.close();
      persistence.close();

      const reopened = new SqlitePersistenceClient(path, verifyTestNativeSession);
      expect(reopened.getNativeMutationIntent(intent.id)).toEqual(intent);
      expect(reopened.getNativeMutationIntent(compensation.id)).toEqual(compensation);
      expect(
        reopened.initializeMutationRecovery('replacement-instance', '2026-07-23T00:00:02.000Z'),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            taskId: task.id,
            workspaceKey,
          }),
        ]),
      );
      const recoveryLease = reopened.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest,
        holderInstanceId: 'replacement-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'recovery',
        policyEpoch: saga.policyEpoch,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:02.100Z',
        expiresAt: '2026-07-23T00:01:02.100Z',
      });
      const recoverySessionId = 'b'.repeat(32);
      expect(
        reopened.bindNativeMutationIntentRecovery(
          intent.id,
          intent.revision,
          recoveryLease,
          recoverySessionId,
          '2026-07-23T00:00:02.200Z',
        ),
      ).toMatchObject({ attempt: 1, leaseFence: String(recoveryLease.fence) });
      reopened.bindNativeMutationIntentRecovery(
        compensation.id,
        compensation.revision,
        recoveryLease,
        recoverySessionId,
        '2026-07-23T00:00:02.200Z',
      );
      intent = reopened.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        recoveryLease,
        '2026-07-23T00:00:02.300Z',
        recoverySessionId,
        { state: 'cleanup_pending' },
      );
      intent = reopened.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        recoveryLease,
        '2026-07-23T00:00:02.400Z',
        recoverySessionId,
        { state: 'completed', cleanupObservation: { state: 'absent' } },
      );
      compensation = reopened.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        recoveryLease,
        '2026-07-23T00:00:02.500Z',
        recoverySessionId,
        {
          state: 'effect_observed',
          effectObservation: {
            source: compensation.auxObservation!,
            destination: { state: 'absent' },
            auxiliary: compensation.expectedSource,
          },
        },
      );
      compensation = reopened.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        recoveryLease,
        '2026-07-23T00:00:02.600Z',
        recoverySessionId,
        { state: 'cleanup_pending' },
      );
      reopened.updateNativeMutationIntent(
        compensation.id,
        compensation.revision,
        recoveryLease,
        '2026-07-23T00:00:02.700Z',
        recoverySessionId,
        { state: 'completed', cleanupObservation: { state: 'absent' } },
      );
      const compensatingSaga = reopened.getEditSaga(saga.id);
      reopened.updateEditSagaUnderLease(
        saga.id,
        compensatingSaga.revision,
        recoveryLease,
        (current) => ({
          ...withoutEditRevision(current),
          state: 'restored',
          updatedAt: '2026-07-23T00:00:02.800Z',
        }),
      );
      expect(reopened.listRecoverableNativeMutationIntents()).toEqual([]);
      reopened.releaseMutationLease(recoveryLease, '2026-07-23T00:00:02.900Z');
      reopened.clearMutationQuarantine(
        workspaceKey,
        recoveryLease.fence,
        '2026-07-23T00:00:03.000Z',
      );
      reopened.close();

      const scalarTamper = new Database(path);
      scalarTamper
        .prepare("UPDATE native_mutation_intents SET state = 'aux_pending' WHERE id = ?")
        .run(intent.id);
      scalarTamper.close();
      const scalarTampered = new SqlitePersistenceClient(path);
      expect(() => scalarTampered.getNativeMutationIntent(intent.id)).toThrow('sealed snapshot');
      expect(() =>
        scalarTampered.initializeMutationRecovery('tamper-instance', '2026-07-23T00:00:03.100Z'),
      ).toThrow('sealed snapshot');
      scalarTampered.close();

      const sealedTamper = new Database(path);
      const validShapeSnapshot = JSON.parse(
        sealedTamper
          .prepare('SELECT snapshot_json FROM native_mutation_intents WHERE id = ?')
          .pluck()
          .get(intent.id) as string,
      ) as Record<string, unknown>;
      const effect = validShapeSnapshot['effectObservation'] as Record<string, unknown>;
      effect['source'] = {
        ...(effect['source'] as Record<string, unknown>),
        identityDigest: 'c'.repeat(64),
      };
      sealedTamper
        .prepare('UPDATE native_mutation_intents SET state = ?, snapshot_json = ? WHERE id = ?')
        .run(intent.state, JSON.stringify(validShapeSnapshot), intent.id);
      sealedTamper.close();
      const sealRejected = new SqlitePersistenceClient(path);
      expect(() => sealRejected.getNativeMutationIntent(intent.id)).toThrow(
        'Invalid persisted Native mutation intent',
      );
      sealRejected.close();

      const jsonTamper = new Database(path);
      const rawSnapshot = JSON.parse(
        jsonTamper
          .prepare('SELECT snapshot_json FROM native_mutation_intents WHERE id = ?')
          .pluck()
          .get(intent.id) as string,
      ) as Record<string, unknown>;
      rawSnapshot['expectedSource'] = {
        ...(rawSnapshot['expectedSource'] as Record<string, unknown>),
        rawContent: 'must-not-be-persisted',
      };
      jsonTamper
        .prepare('UPDATE native_mutation_intents SET state = ?, snapshot_json = ? WHERE id = ?')
        .run(intent.state, JSON.stringify(rawSnapshot), intent.id);
      jsonTamper.close();
      const jsonTampered = new SqlitePersistenceClient(path);
      expect(() => jsonTampered.getNativeMutationIntent(intent.id)).toThrow('unknown or missing');
      expect(() =>
        jsonTampered.initializeMutationRecovery('tamper-instance', '2026-07-23T00:00:03.200Z'),
      ).toThrow('unknown or missing');
      jsonTampered.close();
    });

    it('refuses to create a first intent after the Saga already reached effect-pending', async () => {
      const fixture = await nativeIntentFixture('missing-intent');
      const current = fixture.persistence.getEditSaga(fixture.saga.id);
      fixture.persistence.updateEditSagaUnderLease(
        current.id,
        current.revision,
        fixture.token,
        (snapshot) => ({
          ...withoutEditRevision(snapshot),
          state: 'applying',
          steps: snapshot.steps.map((step) => ({ ...step, state: 'effect_pending' as const })),
          updatedAt: '2026-07-23T00:00:01.100Z',
        }),
      );
      expect(() =>
        fixture.persistence.prepareNativeMutationIntent(
          persistedNativeIntentSeed(fixture.saga, fixture.token),
          fixture.token,
          '2026-07-23T00:00:01.200Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      const inspection = new Database(fixture.path, { readonly: true });
      expect(inspection.prepare('SELECT COUNT(*) FROM native_mutation_intents').pluck().get()).toBe(
        0,
      );
      inspection.close();
      fixture.persistence.close();
    });

    it('persists quarantine and disables native authority when expiry invalidation fails', async () => {
      let nativeSessionLive = true;
      const invalidations: Array<{ workspaceKey: string; minimumFence: string }> = [];
      const fixture = await nativeIntentFixture(
        'expired-intent',
        '2026-07-23T00:00:02.000Z',
        'before',
        'after',
        {
          verifyNativeSession(binding) {
            verifyTestNativeSession(binding);
            if (!nativeSessionLive) throw new MutationLeaseStaleError();
          },
          invalidateNativeWorkspace(workspaceKey, minimumFence) {
            invalidations.push({ workspaceKey, minimumFence });
            nativeSessionLive = false;
            throw new Error('simulated native invalidation failure');
          },
        },
      );
      const seed = persistedNativeIntentSeed(fixture.saga, fixture.token);
      let intent = fixture.persistence.prepareNativeMutationIntent(
        seed,
        fixture.token,
        '2026-07-23T00:00:01.100Z',
      );
      intent = fixture.persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        fixture.token,
        '2026-07-23T00:00:01.200Z',
        seed.nativeSessionId,
        { state: 'aux_pending' },
      );
      const staged: NativeMutationRevision = {
        state: 'present',
        identityDigest: 'e'.repeat(64),
        contentHash: intent.temp!.expectedContentHash,
        size: intent.temp!.expectedSize,
        mode: intent.temp!.expectedMode,
        nlink: 1,
      };
      intent = fixture.persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        fixture.token,
        '2026-07-23T00:00:01.300Z',
        seed.nativeSessionId,
        { state: 'aux_observed', auxObservation: staged },
      );
      intent = fixture.persistence.updateNativeMutationIntent(
        intent.id,
        intent.revision,
        fixture.token,
        '2026-07-23T00:00:01.400Z',
        seed.nativeSessionId,
        { state: 'effect_pending' },
      );
      expect(() =>
        fixture.persistence.updateNativeMutationIntent(
          intent.id,
          intent.revision,
          fixture.token,
          '2026-07-23T00:00:02.000Z',
          seed.nativeSessionId,
          {
            state: 'effect_observed',
            effectObservation: {
              source: staged,
              destination: { state: 'absent' },
              auxiliary: seed.expectedSource,
            },
          },
        ),
      ).toThrow(MutationQuarantinedError);
      expect(invalidations).toEqual([
        {
          workspaceKey: fixture.token.workspaceKey,
          minimumFence: String(fixture.token.fence + 1),
        },
      ]);
      expect(fixture.persistence.isNativeMutationAuthorityAvailable()).toBe(false);
      expect(() =>
        fixture.persistence.updateNativeMutationIntent(
          intent.id,
          intent.revision,
          fixture.token,
          '2026-07-23T00:00:02.001Z',
          seed.nativeSessionId,
          {
            state: 'effect_observed',
            effectObservation: {
              source: staged,
              destination: { state: 'absent' },
              auxiliary: seed.expectedSource,
            },
          },
        ),
      ).toThrow(MutationLeaseStaleError);
      expect(() => fixture.persistence.startTurn(fixture.taskId, 'blocked')).toThrow(
        MutationQuarantinedError,
      );
      fixture.persistence.close();
      const reopened = new SqlitePersistenceClient(fixture.path, verifyTestNativeSession);
      expect(() => reopened.startTurn(fixture.taskId, 'still blocked after reopen')).toThrow(
        MutationQuarantinedError,
      );
      reopened.close();
    });

    it('never stores preimage or postimage bytes in SQLite intent records or sidecars', async () => {
      const preimage = `PRE-${randomUUID()}-${randomUUID()}`;
      const postimage = `POST-${randomUUID()}-${randomUUID()}`;
      const fixture = await nativeIntentFixture(
        'opaque-intent',
        '2026-07-23T00:01:01.000Z',
        preimage,
        postimage,
      );
      fixture.persistence.prepareNativeMutationIntent(
        persistedNativeIntentSeed(fixture.saga, fixture.token),
        fixture.token,
        '2026-07-23T00:00:01.100Z',
      );
      fixture.persistence.close();
      for (const file of [fixture.path, `${fixture.path}-wal`, `${fixture.path}-shm`]) {
        if (!existsSync(file)) continue;
        const bytes = readFileSync(file);
        expect(bytes.includes(Buffer.from(preimage))).toBe(false);
        expect(bytes.includes(Buffer.from(postimage))).toBe(false);
      }
    });

    it('quarantines expiry and blocks every Task sharing the workspace until recovery', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const sibling = persistence.createTask();
      const unrelated = persistence.createTask();
      const lateBinding = persistence.createTask();
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/shared',
        'b'.repeat(64),
      );
      bindMutationWorkspace(persistence, sibling.id, '/workspace/shared', 'b'.repeat(64));
      bindMutationWorkspace(persistence, unrelated.id, '/workspace/other', 'c'.repeat(64));
      const turn = persistence.startTurn(task.id, 'expire lease');
      const staged = await stageEditSagaRequest(
        {
          id: 'expired-saga',
          taskId: task.id,
          turnId: turn.turnId,
          operationId: 'expired-operation',
          plan: persistedEditPlan(),
          createdAt: '2026-07-23T00:00:00.000Z',
        },
        new PersistenceTestArtifacts(),
      );
      const saga = persistence.prepareEditSaga(staged);
      const input = {
        workspaceKey,
        rootIdentityDigest: 'b'.repeat(64),
        holderInstanceId: 'instance-a',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward' as const,
        policyEpoch: 0,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:00:02.000Z',
      };
      const expired = persistence.acquireMutationLease(input);
      expect(() =>
        persistence.acquireMutationLease({
          ...input,
          holderInstanceId: 'instance-b',
          now: '2026-07-23T00:00:03.000Z',
          expiresAt: '2026-07-23T00:01:03.000Z',
        }),
      ).toThrow(MutationQuarantinedError);
      expect(() =>
        persistence.renewMutationLease(
          expired,
          '2026-07-23T00:00:04.000Z',
          '2026-07-23T00:01:04.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      expect(() => persistence.startTurn(sibling.id, 'must wait')).toThrow(
        MutationQuarantinedError,
      );
      persistence.queueInput(sibling.id, 'queued while recovering', 'queued-recovery-operation');
      expect(persistence.startNextQueued(sibling.id)).toBeNull();
      expect(persistence.startTurn(unrelated.id, 'can proceed')).toBeDefined();

      const recovery = persistence.acquireMutationLease({
        ...input,
        holderInstanceId: 'recovery-instance',
        purpose: 'recovery',
        now: '2026-07-23T00:00:05.000Z',
        expiresAt: '2026-07-23T00:01:05.000Z',
      });
      expect(recovery.fence).toBeGreaterThan(expired.fence);
      persistence.releaseMutationLease(recovery, '2026-07-23T00:00:06.000Z');
      expect(() =>
        persistence.setWorkspaceBinding(lateBinding.id, {
          path: '/workspace/shared',
          workspaceKey,
          rootIdentityDigest: 'b'.repeat(64),
        }),
      ).toThrow(MutationQuarantinedError);
      persistence.updateEditSaga(saga.id, saga.revision, (current) => ({
        ...withoutEditRevision(current),
        state: 'restored',
        updatedAt: '2026-07-23T00:00:07.000Z',
      }));
      persistence.clearMutationQuarantine(workspaceKey, recovery.fence, '2026-07-23T00:00:08.000Z');
      expect(persistence.startNextQueued(sibling.id)).toMatchObject({
        started: { text: 'queued while recovering' },
      });
      persistence.close();
    });

    it('fails closed on clock rollback and persists startup quarantine', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/clock',
        'd'.repeat(64),
      );
      const turn = persistence.startTurn(task.id, 'clock lease');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'clock-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'clock-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const token = persistence.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest: 'd'.repeat(64),
        holderInstanceId: 'old-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: 0,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:10.000Z',
        expiresAt: '2026-07-23T00:01:10.000Z',
      });
      expect(() =>
        persistence.renewMutationLease(
          token,
          '2026-07-23T00:00:09.000Z',
          '2026-07-23T00:01:09.000Z',
        ),
      ).toThrow(MutationClockRollbackError);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      const quarantines = reopened.initializeMutationRecovery(
        'new-instance',
        '2026-07-23T00:00:11.000Z',
      );
      expect(quarantines).toEqual([
        expect.objectContaining({ taskId: task.id, reason: 'clock_rollback' }),
      ]);
      expect(() => reopened.startTurn(task.id, 'still blocked')).toThrow(MutationQuarantinedError);
      reopened.close();
    });

    it('advances multi-step Native intents forward and compensates them in strict reverse order', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '4'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'multi-step native journal');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'multi-native-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'multi-native-operation',
            plan: persistedTwoStepEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const token = persistence.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest,
        holderInstanceId: 'multi-native-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: saga.policyEpoch,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:01:01.000Z',
      });

      const forwardOne = observeNativeUpdateIntent(
        persistence,
        persistedNativeUpdateSeed(saga, token, 1, 'forward', 'multi-forward-1'),
        token,
        'a',
      );
      const forwardTwo = observeNativeUpdateIntent(
        persistence,
        persistedNativeUpdateSeed(
          persistence.getEditSaga(saga.id),
          token,
          2,
          'forward',
          'multi-forward-2',
        ),
        token,
        'b',
      );
      expect(persistence.getEditSaga(saga.id).steps.map(({ state }) => state)).toEqual([
        'effect_observed',
        'effect_observed',
      ]);

      expect(() =>
        persistence.prepareNativeMutationIntent(
          persistedNativeUpdateSeed(
            persistence.getEditSaga(saga.id),
            token,
            1,
            'compensation',
            'out-of-order-compensation-1',
            forwardOne.staged,
          ),
          token,
          '2026-07-23T00:00:02.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      observeNativeUpdateIntent(
        persistence,
        persistedNativeUpdateSeed(
          persistence.getEditSaga(saga.id),
          token,
          2,
          'compensation',
          'multi-compensation-2',
          forwardTwo.staged,
        ),
        token,
        'c',
      );
      observeNativeUpdateIntent(
        persistence,
        persistedNativeUpdateSeed(
          persistence.getEditSaga(saga.id),
          token,
          1,
          'compensation',
          'multi-compensation-1',
          forwardOne.staged,
        ),
        token,
        'd',
      );
      expect(persistence.getEditSaga(saga.id)).toMatchObject({
        state: 'compensating',
        steps: [{ state: 'restored' }, { state: 'restored' }],
      });
      persistence.close();
    });

    it.each(['add', 'delete', 'rename'] as const)(
      'pairs a %s intent effect with the matching SQLite Saga step',
      async (kind) => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const rootIdentityDigest = editHash(`root:${kind}`);
        const workspaceKey = bindMutationWorkspace(
          persistence,
          task.id,
          '/workspace',
          rootIdentityDigest,
        );
        const turn = persistence.startTurn(task.id, `${kind} native journal`);
        const saga = persistence.prepareEditSaga(
          await stageEditSagaRequest(
            {
              id: `${kind}-native-saga`,
              taskId: task.id,
              turnId: turn.turnId,
              operationId: `${kind}-native-operation`,
              plan: persistedEditPlanForKind(kind),
              createdAt: '2026-07-23T00:00:00.000Z',
            },
            new PersistenceTestArtifacts(),
          ),
        );
        const token = persistence.acquireMutationLease({
          workspaceKey,
          rootIdentityDigest,
          holderInstanceId: `${kind}-native-instance`,
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: saga.id,
          purpose: 'forward',
          policyEpoch: saga.policyEpoch,
          intentDigest: saga.planDigest,
          now: '2026-07-23T00:00:01.000Z',
          expiresAt: '2026-07-23T00:01:01.000Z',
        });
        const step = saga.steps[0]!;
        const expectedSource =
          kind === 'add'
            ? ({ state: 'absent' } as const)
            : ({ state: 'present' as const, ...step.operation.preRevision! } as const);
        const seed = createNativeMutationIntentSeed({
          id: `${kind}-native-intent`,
          sagaId: saga.id,
          ordinal: 1,
          direction: 'forward',
          kind,
          operationDigest: editHash(JSON.stringify(step.operation)),
          workspaceKey,
          rootIdentityDigest,
          policyEpoch: saga.policyEpoch,
          leaseFence: String(token.fence),
          nativeSessionId: '6'.repeat(32),
          sourceSegments: ['src', `${kind}.ts`],
          destinationSegments: kind === 'rename' ? ['src', 'renamed.ts'] : null,
          expectedSource,
          expectedDestination: { state: 'absent' },
          artifact:
            kind === 'add'
              ? {
                  artifactId: step.operation.postArtifact!.artifactId,
                  contentHash: step.operation.postArtifact!.contentHash,
                  size: step.operation.postArtifact!.size,
                  expectedMode: NATIVE_ADDED_FILE_MODE,
                }
              : null,
          createdAt: '2026-07-23T00:00:02.000Z',
        });
        let intent = persistence.prepareNativeMutationIntent(seed, token, seed.createdAt);
        let staged: NativeMutationRevision | null = null;
        if (intent.temp !== null) {
          intent = persistence.updateNativeMutationIntent(
            intent.id,
            intent.revision,
            token,
            seed.createdAt,
            seed.nativeSessionId,
            { state: 'aux_pending' },
          );
          staged = {
            state: 'present',
            identityDigest: 'f'.repeat(64),
            contentHash: intent.temp!.expectedContentHash,
            size: intent.temp!.expectedSize,
            mode: intent.temp!.expectedMode,
            nlink: 1,
          };
          intent = persistence.updateNativeMutationIntent(
            intent.id,
            intent.revision,
            token,
            seed.createdAt,
            seed.nativeSessionId,
            { state: 'aux_observed', auxObservation: staged },
          );
        }
        intent = persistence.updateNativeMutationIntent(
          intent.id,
          intent.revision,
          token,
          seed.createdAt,
          seed.nativeSessionId,
          { state: 'effect_pending' },
        );
        expect(persistence.getEditSaga(saga.id).steps[0]!.state).toBe('effect_pending');
        const effectObservation =
          kind === 'add'
            ? {
                source: staged!,
                destination: { state: 'absent' as const },
                auxiliary: { state: 'absent' as const },
              }
            : kind === 'delete'
              ? {
                  source: { state: 'absent' as const },
                  destination: { state: 'absent' as const },
                  auxiliary: expectedSource,
                }
              : {
                  source: { state: 'absent' as const },
                  destination: expectedSource,
                  auxiliary: { state: 'absent' as const },
                };
        persistence.updateNativeMutationIntent(
          intent.id,
          intent.revision,
          token,
          seed.createdAt,
          seed.nativeSessionId,
          { state: 'effect_observed', effectObservation },
        );
        expect(persistence.getEditSaga(saga.id).steps[0]!.state).toBe('effect_observed');

        const compensationKind =
          kind === 'add' ? ('delete' as const) : kind === 'delete' ? ('add' as const) : kind;
        const compensationExpectedSource =
          compensationKind === 'add'
            ? ({ state: 'absent' } as const)
            : kind === 'add'
              ? staged!
              : expectedSource;
        const compensationSeed = createNativeMutationIntentSeed({
          id: `${kind}-native-compensation`,
          sagaId: saga.id,
          ordinal: 1,
          direction: 'compensation',
          kind: compensationKind,
          operationDigest: editHash(JSON.stringify(step.operation)),
          workspaceKey,
          rootIdentityDigest,
          policyEpoch: saga.policyEpoch,
          leaseFence: String(token.fence),
          nativeSessionId: '6'.repeat(32),
          sourceSegments: kind === 'rename' ? ['src', 'renamed.ts'] : ['src', `${kind}.ts`],
          destinationSegments: kind === 'rename' ? ['src', 'rename.ts'] : null,
          expectedSource: compensationExpectedSource,
          expectedDestination: { state: 'absent' },
          artifact:
            compensationKind === 'add'
              ? {
                  artifactId: step.operation.preArtifact!.artifactId,
                  contentHash: step.operation.preArtifact!.contentHash,
                  size: step.operation.preArtifact!.size,
                  expectedMode: step.operation.preRevision!.mode,
                }
              : null,
          createdAt: '2026-07-23T00:00:03.000Z',
        });
        let compensation = persistence.prepareNativeMutationIntent(
          compensationSeed,
          token,
          compensationSeed.createdAt,
        );
        let restored: NativeMutationRevision | null = null;
        if (compensation.temp !== null) {
          const temp = compensation.temp;
          compensation = persistence.updateNativeMutationIntent(
            compensation.id,
            compensation.revision,
            token,
            compensationSeed.createdAt,
            compensationSeed.nativeSessionId,
            { state: 'aux_pending' },
          );
          restored = {
            state: 'present',
            identityDigest: 'e'.repeat(64),
            contentHash: temp.expectedContentHash,
            size: temp.expectedSize,
            mode: temp.expectedMode,
            nlink: 1,
          };
          compensation = persistence.updateNativeMutationIntent(
            compensation.id,
            compensation.revision,
            token,
            compensationSeed.createdAt,
            compensationSeed.nativeSessionId,
            { state: 'aux_observed', auxObservation: restored },
          );
        }
        compensation = persistence.updateNativeMutationIntent(
          compensation.id,
          compensation.revision,
          token,
          compensationSeed.createdAt,
          compensationSeed.nativeSessionId,
          { state: 'effect_pending' },
        );
        expect(persistence.getEditSaga(saga.id).steps[0]!.state).toBe('compensation_pending');
        const compensationObservation =
          compensationKind === 'add'
            ? {
                source: restored!,
                destination: { state: 'absent' as const },
                auxiliary: { state: 'absent' as const },
              }
            : compensationKind === 'delete'
              ? {
                  source: { state: 'absent' as const },
                  destination: { state: 'absent' as const },
                  auxiliary: compensationExpectedSource,
                }
              : {
                  source: { state: 'absent' as const },
                  destination: compensationExpectedSource,
                  auxiliary: { state: 'absent' as const },
                };
        persistence.updateNativeMutationIntent(
          compensation.id,
          compensation.revision,
          token,
          compensationSeed.createdAt,
          compensationSeed.nativeSessionId,
          { state: 'effect_observed', effectObservation: compensationObservation },
        );
        expect(persistence.getEditSaga(saga.id).steps[0]!.state).toBe('restored');
        persistence.close();
      },
    );

    it('rechecks the exact lease inside the immediate intent transaction', async () => {
      const fixture = await nativeIntentFixture('native-prepare-race');
      const concurrent = new SqlitePersistenceClient(fixture.path, verifyTestNativeSession);
      const seed = persistedNativeIntentSeed(fixture.saga, fixture.token);
      const originalAssert = fixture.persistence.assertMutationLease.bind(fixture.persistence);
      let interleaved = false;
      fixture.persistence.assertMutationLease = (token, now) => {
        originalAssert(token, now);
        if (interleaved) return;
        interleaved = true;
        concurrent.renewMutationLease(
          token,
          '2026-07-23T00:00:01.050Z',
          '2026-07-23T00:01:01.050Z',
        );
      };
      expect(() =>
        fixture.persistence.prepareNativeMutationIntent(
          seed,
          fixture.token,
          '2026-07-23T00:00:01.000Z',
        ),
      ).toThrow(MutationLeaseStaleError);
      expect(fixture.persistence.listRecoverableNativeMutationIntents()).toEqual([]);
      concurrent.close();
      fixture.persistence.close();
    });

    it('fences a held lease when policy changes before release', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/policy-fence',
        'e'.repeat(64),
      );
      const turn = persistence.startTurn(task.id, 'policy lease');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'policy-fence-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'policy-fence-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const token = persistence.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest: 'e'.repeat(64),
        holderInstanceId: 'policy-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: 0,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:01:01.000Z',
      });
      persistence.setAccessPreset(task.id, 'auto');
      expect(() => persistence.releaseMutationLease(token, '2026-07-23T00:00:02.000Z')).toThrow(
        MutationLeaseStaleError,
      );
      expect(() => persistence.startTurn(task.id, 'blocked after policy change')).toThrow(
        MutationQuarantinedError,
      );
      persistence.close();
    });

    it('quarantines a previous-instance holder and interrupts its Turn at startup', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const sibling = persistence.createTask();
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/restart',
        'f'.repeat(64),
      );
      bindMutationWorkspace(persistence, sibling.id, '/workspace/restart', 'f'.repeat(64));
      const turn = persistence.startTurn(task.id, 'restart lease');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'restart-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'restart-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const oldToken = persistence.acquireMutationLease({
        workspaceKey,
        rootIdentityDigest: 'f'.repeat(64),
        holderInstanceId: 'previous-instance',
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: 0,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T01:00:01.000Z',
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(
        reopened.initializeMutationRecovery('current-instance', '2026-07-23T00:00:02.000Z'),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ taskId: task.id, reason: 'unclean_shutdown' }),
          expect.objectContaining({ taskId: sibling.id, reason: 'unclean_shutdown' }),
        ]),
      );
      expect(reopened.snapshot(task.id).activeTurn).toBeNull();
      expect(() => reopened.releaseMutationLease(oldToken, '2026-07-23T00:00:03.000Z')).toThrow(
        MutationLeaseStaleError,
      );
      expect(() => reopened.startTurn(sibling.id, 'same workspace blocked')).toThrow(
        MutationQuarantinedError,
      );
      reopened.close();
    });

    it('recovers multiple unresolved Sagas in one workspace quarantine session', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '0'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/multi-recovery',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'multiple recovery');
      const first = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'multi-recovery-a',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'multi-recovery-operation-a',
            plan: persistedEditPlan('before-a', 'after-a'),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const second = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'multi-recovery-b',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'multi-recovery-operation-b',
            plan: persistedEditPlan('before-b', 'after-b'),
            createdAt: '2026-07-23T00:00:01.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.initializeMutationRecovery('multi-recovery-instance', '2026-07-23T00:00:02.000Z');
      const recover = (saga: typeof first, ordinal: number) => {
        const token = reopened.acquireMutationLease({
          workspaceKey,
          rootIdentityDigest,
          holderInstanceId: `multi-recovery-${ordinal}`,
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: saga.id,
          purpose: 'recovery',
          policyEpoch: saga.policyEpoch,
          intentDigest: saga.planDigest,
          now: `2026-07-23T00:00:0${ordinal + 2}.000Z`,
          expiresAt: `2026-07-23T00:01:0${ordinal + 2}.000Z`,
        });
        reopened.releaseMutationLease(token, `2026-07-23T00:00:0${ordinal + 3}.000Z`);
        reopened.updateEditSaga(saga.id, saga.revision, (current) => ({
          ...withoutEditRevision(current),
          state: 'restored',
          updatedAt: `2026-07-23T00:00:1${ordinal}.000Z`,
        }));
        return token;
      };
      recover(first, 1);
      const finalToken = recover(second, 3);
      reopened.clearMutationQuarantine(workspaceKey, finalToken.fence, '2026-07-23T00:00:20.000Z');
      expect(reopened.startTurn(task.id, 'recovery complete')).toBeDefined();
      reopened.close();
    });

    it('rejects rebinding into quarantine and cannot move an existing Saga to another workspace', async () => {
      const { persistence } = createPersistence();
      const owner = persistence.createTask();
      const newcomer = persistence.createTask();
      const rootA = '1'.repeat(64);
      const rootB = '2'.repeat(64);
      const workspaceA = bindMutationWorkspace(persistence, owner.id, '/workspace/a', rootA);
      const turn = persistence.startTurn(owner.id, 'bound saga');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'binding-saga',
            taskId: owner.id,
            turnId: turn.turnId,
            operationId: 'binding-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const workspaceB = mutationWorkspaceKey('/workspace/b', rootB);
      persistence.setWorkspaceBinding(owner.id, {
        path: '/workspace/b',
        workspaceKey: workspaceB,
        rootIdentityDigest: rootB,
      });
      expect(() =>
        persistence.acquireMutationLease({
          workspaceKey: workspaceB,
          rootIdentityDigest: rootB,
          holderInstanceId: 'wrong-workspace-instance',
          taskId: owner.id,
          turnId: turn.turnId,
          sagaId: saga.id,
          purpose: 'forward',
          policyEpoch: saga.policyEpoch,
          intentDigest: saga.planDigest,
          now: '2026-07-23T00:00:01.000Z',
          expiresAt: '2026-07-23T00:01:01.000Z',
        }),
      ).toThrow(MutationLeaseStaleError);
      persistence.setWorkspaceBinding(owner.id, {
        path: '/workspace/a',
        workspaceKey: workspaceA,
        rootIdentityDigest: rootA,
      });
      const token = persistence.acquireMutationLease({
        workspaceKey: workspaceA,
        rootIdentityDigest: rootA,
        holderInstanceId: 'binding-instance',
        taskId: owner.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        purpose: 'forward',
        policyEpoch: saga.policyEpoch,
        intentDigest: saga.planDigest,
        now: '2026-07-23T00:00:10.000Z',
        expiresAt: '2026-07-23T00:01:10.000Z',
      });
      expect(() => persistence.assertMutationLease(token, '2026-07-23T00:00:09.000Z')).toThrow(
        MutationClockRollbackError,
      );
      expect(() =>
        persistence.setWorkspaceBinding(newcomer.id, {
          path: '/workspace/a',
          workspaceKey: workspaceA,
          rootIdentityDigest: rootA,
        }),
      ).toThrow(MutationQuarantinedError);

      expect(() =>
        persistence.setWorkspaceBinding(owner.id, {
          path: '/workspace/b',
          workspaceKey: workspaceB,
          rootIdentityDigest: rootB,
        }),
      ).toThrow(MutationQuarantinedError);
      persistence.close();
    });

    it('uses the immutable Saga workspace for startup quarantine after Task rebinding', async () => {
      const { persistence, path } = createPersistence();
      const owner = persistence.createTask();
      const siblingA = persistence.createTask();
      const unrelatedB = persistence.createTask();
      const rootA = '3'.repeat(64);
      const rootB = '4'.repeat(64);
      const workspaceA = bindMutationWorkspace(persistence, owner.id, '/workspace/a', rootA);
      bindMutationWorkspace(persistence, siblingA.id, '/workspace/a', rootA);
      const workspaceB = bindMutationWorkspace(persistence, unrelatedB.id, '/workspace/b', rootB);
      const turn = persistence.startTurn(owner.id, 'immutable startup scope');
      persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'immutable-startup-saga',
            taskId: owner.id,
            turnId: turn.turnId,
            operationId: 'immutable-startup-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      persistence.setWorkspaceBinding(owner.id, {
        path: '/workspace/b',
        workspaceKey: workspaceB,
        rootIdentityDigest: rootB,
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      const quarantines = reopened.initializeMutationRecovery(
        'immutable-startup-instance',
        '2026-07-23T00:00:01.000Z',
      );
      expect(quarantines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ taskId: owner.id, workspaceKey: workspaceA }),
          expect.objectContaining({ taskId: siblingA.id, workspaceKey: workspaceA }),
        ]),
      );
      expect(() => reopened.startTurn(owner.id, 'owner blocked')).toThrow(MutationQuarantinedError);
      expect(() => reopened.startTurn(siblingA.id, 'sibling blocked')).toThrow(
        MutationQuarantinedError,
      );
      expect(reopened.startTurn(unrelatedB.id, 'unrelated proceeds')).toBeDefined();
      reopened.close();
    });

    it('re-arms a cleared moved-owner quarantine row during startup recovery', async () => {
      const { persistence, path } = createPersistence();
      const owner = persistence.createTask();
      const rootA = '5'.repeat(64);
      const rootB = '7'.repeat(64);
      const workspaceA = bindMutationWorkspace(persistence, owner.id, '/workspace/a', rootA);
      const turn = persistence.startTurn(owner.id, 'quarantine history');
      const firstSaga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'cleared-history-saga',
            taskId: owner.id,
            turnId: turn.turnId,
            operationId: 'cleared-history-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const expired = persistence.acquireMutationLease({
        workspaceKey: workspaceA,
        rootIdentityDigest: rootA,
        holderInstanceId: 'cleared-owner',
        taskId: owner.id,
        turnId: turn.turnId,
        sagaId: firstSaga.id,
        purpose: 'forward',
        policyEpoch: firstSaga.policyEpoch,
        intentDigest: firstSaga.planDigest,
        now: '2026-07-23T00:00:01.000Z',
        expiresAt: '2026-07-23T00:00:02.000Z',
      });
      expect(() => persistence.assertMutationLease(expired, '2026-07-23T00:00:03.000Z')).toThrow(
        MutationQuarantinedError,
      );
      const recovery = persistence.acquireMutationLease({
        workspaceKey: workspaceA,
        rootIdentityDigest: rootA,
        holderInstanceId: 'cleared-recovery',
        taskId: owner.id,
        turnId: turn.turnId,
        sagaId: firstSaga.id,
        purpose: 'recovery',
        policyEpoch: firstSaga.policyEpoch,
        intentDigest: firstSaga.planDigest,
        now: '2026-07-23T00:00:04.000Z',
        expiresAt: '2026-07-23T00:01:04.000Z',
      });
      persistence.releaseMutationLease(recovery, '2026-07-23T00:00:05.000Z');
      persistence.updateEditSaga(firstSaga.id, firstSaga.revision, (current) => ({
        ...withoutEditRevision(current),
        state: 'restored',
        updatedAt: '2026-07-23T00:00:06.000Z',
      }));
      persistence.clearMutationQuarantine(workspaceA, recovery.fence, '2026-07-23T00:00:07.000Z');

      persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'rearmed-history-saga',
            taskId: owner.id,
            turnId: turn.turnId,
            operationId: 'rearmed-history-operation',
            plan: persistedEditPlan('before-2', 'after-2'),
            createdAt: '2026-07-23T00:00:08.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      const workspaceB = mutationWorkspaceKey('/workspace/b', rootB);
      persistence.setWorkspaceBinding(owner.id, {
        path: '/workspace/b',
        workspaceKey: workspaceB,
        rootIdentityDigest: rootB,
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(
        reopened.initializeMutationRecovery('rearmed-startup-instance', '2026-07-23T00:00:09.000Z'),
      ).toContainEqual(
        expect.objectContaining({
          taskId: owner.id,
          workspaceKey: workspaceA,
          sourceSagaId: 'rearmed-history-saga',
        }),
      );
      expect(() => reopened.startTurn(owner.id, 'must remain blocked')).toThrow(
        MutationQuarantinedError,
      );
      reopened.close();
    });

    it('fails closed instead of granting a legacy path-only workspace identity', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.setWorkspace(task.id, '/workspace/legacy');
      const turn = persistence.startTurn(task.id, 'legacy binding');
      const saga = persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'legacy-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'legacy-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      expect(() =>
        persistence.acquireMutationLease({
          workspaceKey: saga.workspaceKey!,
          rootIdentityDigest: saga.rootIdentityDigest!,
          holderInstanceId: 'legacy-instance',
          taskId: task.id,
          turnId: turn.turnId,
          sagaId: saga.id,
          purpose: 'forward',
          policyEpoch: saga.policyEpoch,
          intentDigest: saga.planDigest,
          now: '2026-07-23T00:00:01.000Z',
          expiresAt: '2026-07-23T00:01:01.000Z',
        }),
      ).toThrow(MutationQuarantinedError);
      persistence.close();
    });

    it('migrates an unsealed legacy Saga as unbound and quarantines it for recovery', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '6'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/legacy-saga',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'legacy saga');
      persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'legacy-unsealed-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'legacy-unsealed-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      persistence.close();
      const raw = new Database(path);
      raw
        .prepare(
          `UPDATE edit_sagas SET binding_version = 0,
           workspace_key = NULL, root_identity_digest = NULL WHERE id = ?`,
        )
        .run('legacy-unsealed-saga');
      raw.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getEditSaga('legacy-unsealed-saga')).toMatchObject({
        workspaceKey: null,
        rootIdentityDigest: null,
      });
      expect(
        reopened.initializeMutationRecovery('legacy-recovery-instance', '2026-07-23T00:00:01.000Z'),
      ).toContainEqual(
        expect.objectContaining({
          taskId: task.id,
          workspaceKey,
          reason: 'legacy_unbound_edit_saga',
        }),
      );
      expect(() => reopened.startTurn(task.id, 'blocked legacy')).toThrow(MutationQuarantinedError);
      reopened.close();
    });

    it('backfills v22 Saga operations with fail-closed native identity receipts', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const rootIdentityDigest = '7'.repeat(64);
      const workspaceKey = bindMutationWorkspace(
        persistence,
        task.id,
        '/workspace/v22-saga',
        rootIdentityDigest,
      );
      const turn = persistence.startTurn(task.id, 'v22 saga');
      persistence.prepareEditSaga(
        await stageEditSagaRequest(
          {
            id: 'v22-native-binding-saga',
            taskId: task.id,
            turnId: turn.turnId,
            operationId: 'v22-native-binding-operation',
            plan: persistedEditPlan(),
            createdAt: '2026-07-23T00:00:00.000Z',
          },
          new PersistenceTestArtifacts(),
        ),
      );
      persistence.close();

      const raw = new Database(path);
      const row = raw
        .prepare('SELECT snapshot_json FROM edit_sagas WHERE id = ?')
        .get('v22-native-binding-saga') as { snapshot_json: string };
      const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
      const steps = snapshot['steps'] as Array<{ operation: Record<string, unknown> }>;
      delete steps[0]!.operation['preRevision'];
      snapshot['journalDigest'] = journaledPatchDigest({
        version: 2,
        policyEpoch: snapshot['policyEpoch'] as number,
        workspaceKey: snapshot['workspaceKey'] as string,
        rootIdentityDigest: snapshot['rootIdentityDigest'] as string,
        operations: steps.map(({ operation }) => operation as never),
      });
      raw
        .prepare('UPDATE edit_sagas SET snapshot_json = ? WHERE id = ?')
        .run(JSON.stringify(snapshot), 'v22-native-binding-saga');
      raw.exec(`
        DROP TABLE native_mutation_recovery_bindings;
        DROP TABLE native_mutation_intents;
        ALTER TABLE edit_sagas DROP COLUMN native_binding_version;
        DELETE FROM schema_migrations WHERE version = 23;
      `);
      raw.close();

      const reopened = new SqlitePersistenceClient(path, verifyTestNativeSession);
      expect(reopened.getEditSaga('v22-native-binding-saga')).toMatchObject({
        steps: [
          {
            operation: {
              preRevision: {
                identityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
                contentHash: editHash('before'),
                size: Buffer.byteLength('before'),
                mode: 0o100000,
                nlink: 1,
              },
            },
          },
        ],
      });
      expect(
        reopened.initializeMutationRecovery('v22-recovery-instance', '2026-07-23T00:00:01.000Z'),
      ).toContainEqual(expect.objectContaining({ taskId: task.id, workspaceKey }));
      expect(() => reopened.startTurn(task.id, 'blocked v22 saga')).toThrow(
        MutationQuarantinedError,
      );
      reopened.close();
    });

    it('persists expanded access policy rules and revokes task-scoped grants by epoch', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const automatic = persistence.createTask(undefined, false, undefined, 'auto');
      expect(persistence.getPermissionPolicy(automatic.id)).toMatchObject({
        preset: 'auto',
        policyEpoch: 0,
        expandedPolicy: { approvalPolicy: 'auto' },
      });
      expect(persistence.listPendingPermissionPolicyEpochs()).toEqual([]);
      expect(persistence.getPermissionPolicy(task.id)).toMatchObject({
        preset: 'ask',
        policyEpoch: 0,
        expandedPolicy: { approvalPolicy: 'ask', allowRules: [] },
      });
      const selected = persistence.setAccessPreset(task.id, 'auto');
      expect(selected).toMatchObject({
        preset: 'auto',
        policyEpoch: 1,
        expandedPolicy: { approvalPolicy: 'auto' },
      });
      expect(selected.expandedPolicy.allowRules).toContainEqual(
        expect.objectContaining({ capability: 'workspace.read' }),
      );
      expect(persistence.listPendingPermissionPolicyEpochs()).toEqual([
        expect.objectContaining({ taskId: task.id, policyEpoch: 1 }),
      ]);
      const firstOutbox = persistence.listPendingPermissionPolicyEpochs()[0]!;
      persistence.markPermissionPolicyEpochDelivered(firstOutbox.id, '2026-07-22T12:00:00.000Z');
      expect(persistence.listPendingPermissionPolicyEpochs()).toEqual([]);
      const grant = createSessionGrant({
        id: 'grant-1',
        subjectId: 'leader',
        capability: 'workspace.read',
        resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
        operations: ['read'],
        scope: 'task',
        expiresAt: '2026-07-22T13:00:00.000Z',
        policyEpoch: 1,
        providerEgress: ['none'],
        sandboxProfiles: ['read-only'],
      });
      expect(() =>
        persistence.savePermissionGrant(task.id, {
          ...grant,
          id: 'future-grant',
          policyEpoch: 2,
        }),
      ).toThrow('Grant policy epoch must match');
      persistence.savePermissionGrant(task.id, grant);
      expect(
        persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:00:00.000Z'),
      ).toEqual([grant]);
      expect(
        persistence.revokePermissionCapability(
          task.id,
          'workspace.read',
          '2026-07-22T12:01:00.000Z',
        ),
      ).toBe(1);
      expect(
        persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:02:00.000Z'),
      ).toEqual([]);
      expect(persistence.getPermissionPolicy(task.id)).toMatchObject({
        policyEpoch: 2,
        revokedCapabilities: ['workspace.read'],
      });
      expect(persistence.setAccessPreset(task.id, 'full', 2)).toMatchObject({
        policyEpoch: 3,
        revokedCapabilities: ['workspace.read'],
      });
      expect(() => persistence.setAccessPreset(task.id, 'ask', 2)).toThrow(
        'Permission policy epoch changed',
      );
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
        preset: 'full',
        policyEpoch: 3,
        expandedPolicy: { approvalPolicy: 'ask' },
        revokedCapabilities: ['workspace.read'],
      });
      // Every resource set the preset expands to has to survive the round trip, or the stored
      // rules stop matching the canonical ones and the Task silently drops back to Ask.
      expect(reopened.getPermissionPolicy(task.id).expandedPolicy.allowRules).toContainEqual(
        expect.objectContaining({
          capability: 'workspace.read',
          auditReason: 'preset_full_disclosure',
          resourceSet: expect.objectContaining({ kind: 'provider-disclosure' }),
        }),
      );
      reopened.close();
    });

    it('persists the Full Access risk acknowledgement across app restarts', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.hasAcknowledgedFullAccessRisk()).toBe(false);

      persistence.acknowledgeFullAccessRisk();
      expect(persistence.hasAcknowledgedFullAccessRisk()).toBe(true);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.hasAcknowledgedFullAccessRisk()).toBe(true);
      reopened.close();
    });

    it('asks again when Full Access was accepted before its confirmation named desktop control', () => {
      const { persistence, path } = createPersistence();
      persistence.close();
      // What a build before 2026-11-15 recorded on accepting the confirmation.
      const raw = new Database(path);
      raw
        .prepare(
          `INSERT INTO settings(key, value, updated_at)
           VALUES ('permissions.full-access-risk-acknowledged', '1', ?)`,
        )
        .run(new Date().toISOString());
      raw.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.hasAcknowledgedFullAccessRisk()).toBe(false);
      // Accepting the current confirmation records its version over the old one.
      reopened.acknowledgeFullAccessRisk();
      expect(reopened.hasAcknowledgedFullAccessRisk()).toBe(true);
      reopened.close();
      const check = new Database(path, { readonly: true });
      expect(
        check
          .prepare(
            "SELECT value FROM settings WHERE key = 'permissions.full-access-risk-acknowledged'",
          )
          .get(),
      ).toEqual({ value: FULL_ACCESS_RISK_ACKNOWLEDGEMENT_VERSION });
      check.close();
    });

    // Adding a rule to an Access preset changes what `expandAccessPreset` produces, so every
    // database written by the previous build stops matching the canonical expansion and would
    // otherwise fall back to Ask. Opening the database re-materializes the rules of a Task whose
    // stored rows are exactly the previous expansion, and only that one.
    describe('legacy preset rule re-materialization', () => {
      const storedRuleKeys = (path: string, taskId: string) => {
        const database = new Database(path);
        const rows = database
          .prepare(
            `SELECT effect, capability, resource_json, operations_json, audit_reason
             FROM permission_rules WHERE task_id = ?`,
          )
          .all(taskId) as {
          effect: string;
          capability: string;
          resource_json: string;
          operations_json: string;
          audit_reason: string | null;
        }[];
        database.close();
        return rows
          .map((row) =>
            JSON.stringify([
              row.effect,
              row.capability,
              JSON.parse(row.resource_json),
              JSON.parse(row.operations_json),
              row.audit_reason,
            ]),
          )
          .sort();
      };

      const writeLegacyRules = (
        path: string,
        taskId: string,
        preset: AccessPreset,
        expand: (preset: AccessPreset) => LegacyExpandedAccessPolicy = legacyExpandAccessPreset,
      ) => {
        const legacy = expand(preset);
        const database = new Database(path);
        database.prepare('DELETE FROM permission_rules WHERE task_id = ?').run(taskId);
        const insert = database.prepare(
          `INSERT INTO permission_rules(
            id, task_id, source, effect, capability, resource_json,
            operations_json, audit_reason, created_at
          ) VALUES (?, ?, 'preset', ?, ?, ?, ?, ?, ?)`,
        );
        for (const [effect, rules] of [
          ['allow', legacy.allowRules],
          ['immutable-deny', legacy.immutableDeny],
        ] as const)
          for (const rule of rules)
            insert.run(
              randomUUID(),
              taskId,
              effect,
              rule.capability,
              JSON.stringify(rule.resourceSet),
              JSON.stringify(rule.operations),
              rule.auditReason ?? null,
              '2026-09-01T00:00:00.000Z',
            );
        database.close();
        return legacy;
      };

      const expectedRuleKeys = (preset: AccessPreset) => {
        const canonical = expandAccessPreset(preset);
        return [
          ...canonical.allowRules.map((rule) => ['allow', rule] as const),
          ...(canonical.immutableDeny ?? []).map((rule) => ['immutable-deny', rule] as const),
        ]
          .map(([effect, rule]) =>
            JSON.stringify([
              effect,
              rule.capability,
              rule.resourceSet,
              [...rule.operations],
              rule.auditReason ?? null,
            ]),
          )
          .sort();
      };

      it.each(['full', 'auto', 'ask'] as const)(
        'keeps the %s preset and re-materializes rules written by the previous build',
        (preset) => {
          const { persistence, path } = createPersistence();
          const task = persistence.createTask();
          persistence.setAccessPreset(task.id, preset);
          const epochBefore = persistence.getPermissionPolicy(task.id).policyEpoch;
          persistence.close();
          writeLegacyRules(path, task.id, preset);

          const reopened = new SqlitePersistenceClient(path);
          const policy = reopened.getPermissionPolicy(task.id);
          expect(policy.preset).toBe(preset);
          // Rules the policy engine evaluated under are no longer the stored ones, so the epoch
          // moves exactly as it does when a Project folder change re-derives Task policy.
          expect(policy.policyEpoch).toBe(epochBefore + 1);
          expect(storedRuleKeys(path, task.id)).toEqual(expectedRuleKeys(preset));
          reopened.close();
        },
      );

      it('revokes grants issued under the previous rules and announces the new epoch', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.setAccessPreset(task.id, 'full');
        const policyEpoch = persistence.getPermissionPolicy(task.id).policyEpoch;
        persistence.savePermissionGrant(task.id, {
          id: 'grant-legacy',
          subjectId: 'leader',
          capability: 'workspace.read',
          resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
          operations: ['read'],
          scope: 'task',
          expiresAt: '2099-01-01T00:00:00.000Z',
          policyEpoch,
          providerEgress: ['none'],
          sandboxProfiles: ['read-only'],
        });
        persistence.close();
        writeLegacyRules(path, task.id, 'full');

        const reopened = new SqlitePersistenceClient(path);
        expect(
          reopened.listPermissionGrants(task.id, 'leader', '2026-09-16T00:00:00.000Z'),
        ).toEqual([]);
        expect(reopened.listPendingPermissionPolicyEpochs()).toContainEqual(
          expect.objectContaining({ taskId: task.id, policyEpoch: policyEpoch + 1 }),
        );
        reopened.close();
      });

      it('leaves an already canonical Task untouched across reopens', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.setAccessPreset(task.id, 'full');
        const epoch = persistence.getPermissionPolicy(task.id).policyEpoch;
        persistence.close();

        for (const _attempt of [0, 1]) {
          const reopened = new SqlitePersistenceClient(path);
          expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
            preset: 'full',
            policyEpoch: epoch,
          });
          reopened.close();
        }
      });

      it('still fails closed for rules matching neither the previous nor the current expansion', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.setAccessPreset(task.id, 'full');
        const epoch = persistence.getPermissionPolicy(task.id).policyEpoch;
        persistence.close();
        writeLegacyRules(path, task.id, 'full');
        const tamper = new Database(path);
        tamper
          .prepare(
            `UPDATE permission_rules SET capability = 'shell.execute',
             resource_json = '{"kind":"all"}', operations_json = '["execute"]'
             WHERE task_id = ? AND capability = 'workspace.read' AND effect = 'allow'`,
          )
          .run(task.id);
        tamper.close();

        const reopened = new SqlitePersistenceClient(path);
        expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
          preset: 'ask',
          policyEpoch: epoch,
          expandedPolicy: { approvalPolicy: 'ask', allowRules: [] },
        });
        reopened.close();
      });

      it('leaves a Task whose stored rules cannot be parsed to the fail-closed path', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.setAccessPreset(task.id, 'full');
        persistence.close();
        const tamper = new Database(path);
        tamper
          .prepare(
            `UPDATE permission_rules SET resource_json = '{"kind":"not-a-resource-set"}'
             WHERE task_id = ?`,
          )
          .run(task.id);
        tamper.close();

        // Opening must not throw on a database it cannot interpret.
        const reopened = new SqlitePersistenceClient(path);
        expect(() => reopened.getPermissionPolicy(task.id)).toThrow();
        reopened.close();
      });

      it('keeps Full across the protected-place upgrade and refreshes its grants only once', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const { policyEpoch } = persistence.setAccessPreset(task.id, 'full');
        persistence.close();
        writeLegacyRules(path, task.id, 'full', legacyExpandAccessPresetBeforeFullProtectedPlaces);
        for (const _attempt of [0, 1]) {
          const reopened = new SqlitePersistenceClient(path);
          expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
            preset: 'full',
            policyEpoch: policyEpoch + 1,
          });
          expect(storedRuleKeys(path, task.id)).toEqual(expectedRuleKeys('full'));
          reopened.close();
        }
      });

      // v0.9.0 refused every read of a protected place outside the Workspace; now app data and OS
      // folders are asked about instead, so a database written by v0.9.0 is rewritten on open.
      describe('rules written by v0.9.0, before the protected external read ask', () => {
        it.each(['ask', 'auto', 'full'] as const)(
          're-materializes a %s Task once and moves its epoch',
          (preset) => {
            const { persistence, path } = createPersistence();
            const task = persistence.createTask();
            persistence.setAccessPreset(task.id, preset);
            const epoch = persistence.getPermissionPolicy(task.id).policyEpoch;
            persistence.close();
            writeLegacyRules(
              path,
              task.id,
              preset,
              legacyExpandAccessPresetBeforeProtectedExternalReadAsk,
            );

            for (const _attempt of [0, 1]) {
              const reopened = new SqlitePersistenceClient(path);
              const policy = reopened.getPermissionPolicy(task.id);
              expect(policy).toMatchObject({ preset, policyEpoch: epoch + 1 });
              expect(policy.expandedPolicy.immutableDeny).toContainEqual(
                expect.objectContaining({
                  capability: 'filesystem.external.read',
                  resourceSet: {
                    kind: 'path-classification',
                    classifications: ['credential', 'signing-key', 'update-key', 'unclassified'],
                  },
                }),
              );
              expect(storedRuleKeys(path, task.id)).toEqual(expectedRuleKeys(preset));
              reopened.close();
            }
          },
        );
      });

      // issue #526 added the Workspace edit allow to Auto only, so a database written between
      // #487 and #526 (the e0fa25c snapshot) needs rewriting for its Auto Tasks and nothing else.
      describe('rules written before #526', () => {
        it('re-materializes an Auto Task and moves its epoch', () => {
          const { persistence, path } = createPersistence();
          const task = persistence.createTask();
          persistence.setAccessPreset(task.id, 'auto');
          const epochBefore = persistence.getPermissionPolicy(task.id).policyEpoch;
          persistence.close();
          writeLegacyRules(path, task.id, 'auto', legacyExpandAccessPresetBefore526);

          const reopened = new SqlitePersistenceClient(path);
          const policy = reopened.getPermissionPolicy(task.id);
          expect(policy).toMatchObject({ preset: 'auto', policyEpoch: epochBefore + 1 });
          expect(policy.expandedPolicy.allowRules).toContainEqual(
            expect.objectContaining({
              capability: 'workspace.write',
              auditReason: 'preset_auto_safe_edit',
            }),
          );
          expect(storedRuleKeys(path, task.id)).toEqual(expectedRuleKeys('auto'));
          expect(reopened.listPendingPermissionPolicyEpochs()).toContainEqual(
            expect.objectContaining({ taskId: task.id, policyEpoch: epochBefore + 1 }),
          );
          reopened.close();
        });

        // #526 left Ask and Full alone, but the later protected external read ask changed every
        // preset's deny set, so these rows are rewritten too (once).
        it.each(['ask', 'full'] as const)(
          're-materializes a %s Task once, for the later external-read change',
          (preset) => {
            const { persistence, path } = createPersistence();
            const task = persistence.createTask();
            persistence.setAccessPreset(task.id, preset);
            const epoch = persistence.getPermissionPolicy(task.id).policyEpoch;
            persistence.close();
            writeLegacyRules(path, task.id, preset, legacyExpandAccessPresetBefore526);

            for (const _attempt of [0, 1]) {
              const reopened = new SqlitePersistenceClient(path);
              expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
                preset,
                policyEpoch: epoch + 1,
              });
              expect(storedRuleKeys(path, task.id)).toEqual(expectedRuleKeys(preset));
              reopened.close();
            }
          },
        );

        it('still fails closed for an Auto Task whose pre-#526 rows were changed by hand', () => {
          const { persistence, path } = createPersistence();
          const task = persistence.createTask();
          persistence.setAccessPreset(task.id, 'auto');
          const epoch = persistence.getPermissionPolicy(task.id).policyEpoch;
          persistence.close();
          writeLegacyRules(path, task.id, 'auto', legacyExpandAccessPresetBefore526);
          const tamper = new Database(path);
          tamper
            .prepare(
              `UPDATE permission_rules SET capability = 'shell.execute',
               resource_json = '{"kind":"all"}', operations_json = '["execute"]'
               WHERE task_id = ? AND capability = 'workspace.read' AND effect = 'allow'`,
            )
            .run(task.id);
          tamper.close();
          const tamperedKeys = storedRuleKeys(path, task.id);

          const reopened = new SqlitePersistenceClient(path);
          expect(reopened.getPermissionPolicy(task.id)).toMatchObject({
            preset: 'ask',
            policyEpoch: epoch,
            expandedPolicy: { approvalPolicy: 'ask', allowRules: [] },
          });
          expect(storedRuleKeys(path, task.id)).toEqual(tamperedKeys);
          reopened.close();
        });
      });
    });

    it('fails closed when stored preset rows are syntactically valid but non-canonical', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      persistence.setAccessPreset(task.id, 'auto');
      const tamper = new Database(path);
      tamper
        .prepare(
          `UPDATE permission_rules SET capability = 'shell.execute',
          resource_json = '{"kind":"all"}', operations_json = '["execute"]'
          WHERE task_id = ? AND effect = 'allow'`,
        )
        .run(task.id);
      tamper.close();

      expect(persistence.getPermissionPolicy(task.id)).toMatchObject({
        preset: 'ask',
        policyEpoch: 1,
        expandedPolicy: { approvalPolicy: 'ask', allowRules: [] },
      });
      expect(persistence.setAccessPreset(task.id, 'full')).toMatchObject({
        preset: 'full',
        policyEpoch: 2,
      });
      persistence.close();
    });

    it('atomically consumes a reviewer one-time token exactly once', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      persistence.registerPermissionOneTimeToken(
        task.id,
        'reviewer-token',
        3,
        '2026-07-22T12:05:00.000Z',
      );

      expect(
        persistence.consumePermissionOneTimeToken(
          task.id,
          'reviewer-token',
          3,
          '2026-07-22T12:00:00.000Z',
        ),
      ).toBe(true);
      expect(
        persistence.consumePermissionOneTimeToken(
          task.id,
          'reviewer-token',
          3,
          '2026-07-22T12:00:01.000Z',
        ),
      ).toBe(false);
      persistence.close();
    });

    it('commits a pending approval, waiting state, and requested event atomically', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);

      const requested = persistence.requestApproval(approvalRequest(task.id, turn.turnId));

      expect(requested.approval).toMatchObject({
        id: 'approval-1',
        taskId: task.id,
        turnId: turn.turnId,
        state: 'pending',
        decision: null,
        revision: 0,
        policyEpoch: 0,
        specDigest: 'c'.repeat(64),
      });
      expect(requested.event).toMatchObject({
        type: 'approval.requested',
        taskId: task.id,
        turnId: turn.turnId,
        approvalId: 'approval-1',
        seq: 6,
      });
      expect(persistence.snapshot(task.id).activeTurn).toMatchObject({
        turnId: turn.turnId,
        stage: 'waiting_approval',
      });

      const inspection = new Database(path, { readonly: true });
      expect(
        inspection
          .prepare('SELECT state, revision, decision FROM approvals WHERE id = ?')
          .get('approval-1'),
      ).toEqual({ state: 'pending', revision: 0, decision: null });
      expect(inspection.prepare('SELECT state FROM turns WHERE id = ?').get(turn.turnId)).toEqual({
        state: 'waiting_approval',
      });
      expect(
        inspection
          .prepare('SELECT type FROM turn_events WHERE task_id = ? AND seq = 6')
          .get(task.id),
      ).toEqual({ type: 'approval.requested' });
      inspection.close();
      persistence.close();
    });

    it('keeps a desktop-control card description through storage, and older rows without one', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const desktopAction = {
        kind: 'input' as const,
        title: '文字を入力します',
        mode: 'background' as const,
        target: {
          resolved: true,
          app: 'charmap.exe',
          window: '文字コード表',
          role: '入力欄',
          name: 'コピーする文字(A):',
        },
        text: 'ABC',
        textRole: 'enter' as const,
        allowTaskGrant: true,
        notes: [],
        openDetails: false,
      };
      const input = approvalRequest(task.id, turn.turnId, {
        display: {
          target: 'C:\\desktop-control.exe',
          impact: 'process',
          execution: '{"argv":["set-value","@s1:e1","ABC"]}',
          desktopAction,
        },
      });
      const requested = persistence.requestApproval(input);
      expect(requested.approval.desktopAction).toEqual(desktopAction);
      expect(
        (requested.event as { approval: { desktopAction?: unknown } }).approval.desktopAction,
      ).toEqual(desktopAction);
      // The same request again is the same card, not a conflict.
      expect(persistence.requestApproval(input).approval.id).toBe(requested.approval.id);
      // A different description of the same call is a different request.
      expect(() =>
        persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, {
            display: { ...input.display, desktopAction: { ...desktopAction, text: 'XYZ' } },
          }),
        ),
      ).toThrow(OperationConflictError);
      expect(persistence.listPendingApprovals(task.id)[0]?.desktopAction).toEqual(desktopAction);

      // A row written before the description existed reads as the plain card, and so does a
      // description that no longer reads as one.
      const second = approvalRequest(task.id, turn.turnId, {
        id: 'approval-2',
        itemId: 'item-2',
        callId: 'call-2',
        challenge: 'challenge-2',
      });
      persistence.requestApproval(second);
      expect(persistence.getApproval(task.id, 'approval-2')).not.toHaveProperty('desktopAction');
      persistence.close();
      const edit = new Database(path);
      edit
        .prepare('UPDATE approvals SET display_json = ? WHERE id = ?')
        .run(
          JSON.stringify({ ...input.display, desktopAction: { kind: 'made-up' } }),
          'approval-1',
        );
      edit.close();
      const reopened = new SqlitePersistenceClient(path, verifyTestNativeSession);
      expect(reopened.getApproval(task.id, 'approval-1')).not.toHaveProperty('desktopAction');
      expect(reopened.getApproval(task.id, 'approval-1').target).toBe('C:\\desktop-control.exe');
      reopened.close();
    });

    it('keeps the Team Worker a card is asked for through storage, and drops one that no longer reads as one', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const requester = { label: '確認係', colorIndex: 1 };
      const input = approvalRequest(task.id, turn.turnId);
      const named = { ...input, display: { ...input.display, requester } };
      const requested = persistence.requestApproval(named);
      expect(requested.approval.requester).toEqual(requester);
      expect((requested.event as { approval: { requester?: unknown } }).approval.requester).toEqual(
        requester,
      );
      expect(toApprovalSummary(requested.approval).requester).toEqual(requester);
      // The same request again is the same card; the same call under another name is a conflict.
      expect(persistence.requestApproval(named).approval.id).toBe(requested.approval.id);
      expect(() =>
        persistence.requestApproval({
          ...input,
          display: { ...input.display, requester: { label: '別の係' } },
        }),
      ).toThrow(OperationConflictError);
      expect(persistence.listPendingApprovals(task.id)[0]?.requester).toEqual(requester);
      expect(persistence.listRecentApprovals(task.id)[0]?.requester).toEqual(requester);

      // A Worker with no desktop mark is named without a color; the Leader's own card names nobody.
      const plain = approvalRequest(task.id, turn.turnId, {
        id: 'approval-2',
        itemId: 'item-2',
        callId: 'call-2',
        challenge: 'challenge-2',
      });
      persistence.requestApproval({
        ...plain,
        display: { ...plain.display, requester: { label: '書き手' } },
      });
      expect(persistence.getApproval(task.id, 'approval-2').requester).toEqual({ label: '書き手' });
      const leader = approvalRequest(task.id, turn.turnId, {
        id: 'approval-3',
        itemId: 'item-3',
        callId: 'call-3',
        challenge: 'challenge-3',
      });
      expect(persistence.requestApproval(leader).approval).not.toHaveProperty('requester');

      // A stored name that no longer reads as one is dropped; the card itself still reads.
      persistence.close();
      const edit = new Database(path);
      edit
        .prepare('UPDATE approvals SET display_json = ? WHERE id = ?')
        .run(
          JSON.stringify({ ...input.display, requester: { label: '', agentId: 'agent-1' } }),
          'approval-1',
        );
      edit.close();
      const reopened = new SqlitePersistenceClient(path, verifyTestNativeSession);
      expect(reopened.getApproval(task.id, 'approval-1')).not.toHaveProperty('requester');
      expect(reopened.getApproval(task.id, 'approval-1').target).toBe(input.display.target);
      reopened.close();
    });

    it('keeps live-only approval detail out of the row, the event, and every later read', () => {
      // A stdin write is approved on its exact characters, which can be a password or a token. The
      // card needs all of them; nothing durable may keep any of them (Issue #473).
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const secret = 'export DB_PASSWORD=hunter2-do-not-store';
      const request = createManagedStdinRequest({
        chars: secret,
        close: true,
        command: {
          sessionId: 'session-1',
          executable: '/bin/sh',
          argv: ['-s'],
          cwd: '/workspace',
        },
      });

      const requested = persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          display: {
            target: managedStdinApprovalTarget(request),
            impact: 'process',
            execution: JSON.stringify(managedStdinApprovalExecution(request)),
          },
          ephemeralExecution: managedStdinEphemeralExecution(request),
        }),
      );

      expect(requested.approval.ephemeralExecution).toContain(secret);
      expect(
        (requested.event as { approval: { ephemeralExecution?: string } }).approval
          .ephemeralExecution,
      ).toContain(secret);

      const inspection = new Database(path, { readonly: true });
      const stored = inspection
        .prepare('SELECT display_json FROM approvals WHERE id = ?')
        .get('approval-1') as { display_json: string };
      const approvalRow = inspection
        .prepare('SELECT spec_digest FROM approvals WHERE id = ?')
        .get('approval-1') as { spec_digest: string };
      const events = inspection
        .prepare('SELECT payload_json FROM turn_events WHERE task_id = ?')
        .all(task.id) as { payload_json: string }[];
      inspection.close();

      // Not one fragment of it, anywhere durable — and no unkeyed digest of it either, because a
      // plain hash stored beside a byte count lets a held database confirm a guessed password.
      for (const fragment of [
        'hunter2',
        'DB_PASSWORD',
        'export DB',
        'ephemeralExecution',
        createHash('sha256').update(secret, 'utf8').digest('hex'),
      ]) {
        expect(stored.display_json).not.toContain(fragment);
        expect(approvalRow.spec_digest).not.toContain(fragment);
        for (const event of events) expect(event.payload_json).not.toContain(fragment);
      }
      // The reads the Renderer uses for pending state and history never revive it either.
      expect(persistence.listPendingApprovals(task.id)[0]?.ephemeralExecution).toBeUndefined();
      expect(persistence.listRecentApprovals(task.id)[0]?.ephemeralExecution).toBeUndefined();
      persistence.close();
    });

    it('persists an exact provider disclosure grant without a schema migration', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const resource = {
        kind: 'provider-disclosure-exact' as const,
        providerId: 'openai',
        canonicalPath: '/workspace/.env',
        sourceDigest: 'd'.repeat(64),
        disclosedDigest: 'e'.repeat(64),
        classifierVersion: 'provider-disclosure-v1',
      };

      const requested = persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          capability: 'workspace.read',
          operation: 'read',
          sandboxProfile: 'read-only',
          resource,
        }),
      );

      expect(requested.approval).toMatchObject({ resource });
      persistence.close();
    });

    it('deduplicates an at-least-once approval request after the Turn starts waiting', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const first = persistence.requestApproval(approvalRequest(task.id, turn.turnId));
      const retried = persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          id: 'approval-retry-id',
          itemId: 'item-retry-id',
          challenge: 'challenge-retry',
          requestedAt: '2026-07-22T12:00:01.000Z',
          expiresAt: '2026-07-22T12:10:00.000Z',
        }),
      );

      expect(retried).toEqual(first);
      expect(persistence.listPendingApprovals(task.id)).toHaveLength(1);
      expect(
        persistence.listEventsAfter(task.id, 0).filter(({ type }) => type === 'approval.requested'),
      ).toHaveLength(1);
      persistence.close();
    });

    it.each(['allow_once', 'deny'] as const)(
      'keeps concurrent tool approvals independent after %s',
      (decision) => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        const first = persistence.requestApproval(approvalRequest(task.id, turn.turnId));
        const second = persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, {
            id: 'approval-2',
            itemId: 'item-2',
            callId: 'call-2',
            challenge: 'challenge-2',
            specDigest: 'd'.repeat(64),
          }),
        );
        expect(persistence.listPendingApprovals(task.id)).toHaveLength(2);
        persistence.resolveApproval({
          taskId: task.id,
          approvalId: first.approval.id,
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge: first.approval.challenge,
          decision,
          operationId: randomUUID(),
          decidedAt: '2026-07-22T12:01:00.000Z',
        });
        expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
        expect(persistence.listPendingApprovals(task.id).map(({ id }) => id)).toEqual([
          second.approval.id,
        ]);
        expect(persistence.getApproval(task.id, second.approval.id)).toMatchObject({
          state: 'pending',
          decision: null,
          revision: 0,
        });
        persistence.resolveApproval({
          taskId: task.id,
          approvalId: second.approval.id,
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge: second.approval.challenge,
          decision: 'deny',
          operationId: randomUUID(),
          decidedAt: '2026-07-22T12:01:01.000Z',
        });
        expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('executing');
        expect(persistence.listPendingApprovals(task.id)).toHaveLength(0);
        persistence.close();
      },
    );

    it('cancels every concurrent tool approval without accepting another request', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      for (const number of [1, 2])
        persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, {
            id: `approval-${number}`,
            callId: `call-${number}`,
          }),
        );
      persistence.cancelTurn(task.id, turn.turnId);
      expect(persistence.listPendingApprovals(task.id)).toHaveLength(0);
      for (const number of [1, 2])
        expect(persistence.getApproval(task.id, `approval-${number}`)).toMatchObject({
          state: 'canceled',
          decision: null,
        });
      expect(() =>
        persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, { id: 'approval-3', callId: 'call-3' }),
        ),
      ).toThrow('Turn is not eligible to request approval');
      persistence.close();
    });

    it('coordinates multiple capability approvals and shared retries against real SQLite', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const published: ReturnType<SqlitePersistenceClient['getApproval']>[] = [];
      const coordinator = new ApprovalCoordinator({
        persistence,
        now: () => '2026-07-22T12:00:00.000Z',
        expiresAt: () => '2026-07-22T13:00:00.000Z',
        getCurrentPolicyEpoch: () => 0,
        isTurnActive: (_taskId, turnId) => persistence.getActiveTurnId(task.id) === turnId,
        evaluatePermission: () => 'approval_required',
        publish: (approval) => published.push(persistence.getApproval(task.id, approval.id)),
      });
      const registry = new ToolRegistry();
      const definition = createToolDefinition({
        toolId: createToolId({
          provider: 'builtin',
          namespace: 'approval',
          name: 'multi',
          version: '1',
        }),
        providerName: 'approval_multi',
        kind: 'network',
        schemaVersion: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'string' },
        sideEffect: 'network',
        risk: 'medium',
        requiredCapabilities: ['network.fetch', 'provider.egress'],
        executionTarget: 'main',
        implementationKind: 'built-in',
        priority: 1,
        workspaceBinding: { kind: 'none' },
        providerCompatibility: ['mock'],
      });
      registry.register(definition);
      const broker = new ToolBroker(registry, () => 0, coordinator.authorizeTool.bind(coordinator));
      let executions = 0;
      broker.registerImplementation({
        toolId: definition.toolId,
        implementationKind: 'built-in',
        execute: () => {
          executions += 1;
          return 'ok';
        },
      });
      const context = { taskId: task.id, turnId: turn.turnId, workspaceId: null, policyEpoch: 0 };
      const snapshot = broker.startTurn(context, 'mock');
      const request = {
        context,
        callId: 'call-retry-shared',
        entry: snapshot.entries[0]!,
        input: {},
      };
      const retryOne = coordinator.authorizeTool(request);
      const retryTwo = coordinator.authorizeTool(request);
      await expect.poll(() => published.length).toBe(1);
      const shared = published[0]!;
      coordinator.resolve({
        taskId: task.id,
        turnId: turn.turnId,
        approvalId: shared.id,
        decision: 'allow_once',
        expectedRevision: 0,
        challenge: shared.challenge,
        operationId: randomUUID(),
      });
      await expect.poll(() => published.length).toBe(2);
      const sharedSecond = published[1]!;
      coordinator.resolve({
        taskId: task.id,
        turnId: turn.turnId,
        approvalId: sharedSecond.id,
        decision: 'allow_once',
        expectedRevision: 0,
        challenge: sharedSecond.challenge,
        operationId: randomUUID(),
      });
      await expect(Promise.all([retryOne, retryTwo])).resolves.toHaveLength(2);

      const dispatch = broker.dispatch({
        taskId: task.id,
        turnId: turn.turnId,
        callId: 'call-multi',
        providerName: 'approval_multi',
        input: {},
      });
      await expect.poll(() => published.length).toBe(3);
      const first = published.at(-1)!;
      coordinator.resolve({
        taskId: task.id,
        turnId: turn.turnId,
        approvalId: first.id,
        decision: 'allow_once',
        expectedRevision: 0,
        challenge: first.challenge,
        operationId: randomUUID(),
      });
      await expect.poll(() => published.length).toBe(4);
      expect(executions).toBe(0);
      const second = published.at(-1)!;
      expect(second.capability).toBe('provider.egress');
      coordinator.resolve({
        taskId: task.id,
        turnId: turn.turnId,
        approvalId: second.id,
        decision: 'allow_once',
        expectedRevision: 0,
        challenge: second.challenge,
        operationId: randomUUID(),
      });
      await expect(dispatch).resolves.toBe('ok');
      expect(executions).toBe(1);
      persistence.close();
    });

    it('cancels only the card of its own tool call and resumes the Turn after the last card', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const otherTask = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const otherTurn = startExecutingTurn(persistence, otherTask.id);
      for (const [id, callId, specDigest] of [
        ['worker-a', 'worker-a:call-1', 'c'],
        ['worker-b', 'worker-b:call-1', 'd'],
        ['leader', 'call-1', 'e'],
      ] as const)
        persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, {
            id,
            itemId: `item-${id}`,
            callId,
            challenge: `challenge-${id}`,
            specDigest: specDigest.repeat(64),
          }),
        );
      // Same raw call id in another Task.
      persistence.requestApproval(
        approvalRequest(otherTask.id, otherTurn.turnId, {
          id: 'other-task',
          callId: 'worker-a:call-1',
          challenge: 'challenge-other-task',
        }),
      );
      const cancel = (
        approvalId: string,
        callId: string,
        taskId: string = task.id,
        turnId: string = turn.turnId,
      ) =>
        persistence.cancelPendingApprovalForCall({
          taskId,
          turnId,
          approvalId,
          callId,
          canceledAt: '2026-07-22T12:01:00.000Z',
        });

      // Bound to its own call: another call, Turn or Task cannot reach the card.
      expect(() => cancel('worker-a', 'worker-b:call-1')).toThrow(
        'Approval does not belong to this tool call',
      );
      expect(() => cancel('worker-a', 'worker-a:call-1', otherTask.id)).toThrow(
        'Approval does not belong to this tool call',
      );
      expect(() => cancel('worker-a', 'worker-a:call-1', task.id, otherTurn.turnId)).toThrow(
        'Approval does not belong to this tool call',
      );
      expect(persistence.listPendingApprovals(task.id)).toHaveLength(3);

      expect(cancel('worker-a', 'worker-a:call-1')).toMatchObject({
        approval: {
          id: 'worker-a',
          callId: 'worker-a:call-1',
          state: 'canceled',
          decision: null,
          revision: 1,
        },
        event: { type: 'approval.canceled', approvalId: 'worker-a', turnId: turn.turnId },
      });
      expect(
        persistence
          .listPendingApprovals(task.id)
          .map(({ id }) => id)
          .sort(),
      ).toEqual(['leader', 'worker-b']);
      expect(persistence.listPendingApprovals(otherTask.id).map(({ id }) => id)).toEqual([
        'other-task',
      ]);
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
      // Already terminal: nothing is rewritten and no second event is written.
      expect(cancel('worker-a', 'worker-a:call-1')).toBeNull();
      expect(canceledApprovalIds(persistence, task.id)).toEqual(['worker-a']);

      cancel('worker-b', 'worker-b:call-1');
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
      persistence.resolveApproval({
        taskId: task.id,
        approvalId: 'leader',
        expectedTurnId: turn.turnId,
        expectedRevision: 0,
        challenge: 'challenge-leader',
        decision: 'deny',
        operationId: randomUUID(),
        decidedAt: '2026-07-22T12:01:00.000Z',
      });
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('executing');
      expect(persistence.snapshot(otherTask.id).activeTurn?.stage).toBe('waiting_approval');

      // A cancellation grants nothing.
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT COUNT(*) AS count FROM permission_one_time_permits').get(),
      ).toEqual({ count: 0 });
      inspection.close();
      expect(
        persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:01:01.000Z'),
      ).toEqual([]);
      persistence.close();
    });

    it('keeps whichever of a cancellation and a user decision commits first', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          id: 'canceled-first',
          callId: 'worker-a:call-1',
          challenge: 'challenge-canceled-first',
        }),
      );
      persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          id: 'decided-first',
          itemId: 'item-decided-first',
          callId: 'worker-b:call-1',
          challenge: 'challenge-decided-first',
          specDigest: 'd'.repeat(64),
        }),
      );
      const decide = (approvalId: string, decision: 'allow_once' | 'allow_task') =>
        persistence.resolveApproval({
          taskId: task.id,
          approvalId,
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge: `challenge-${approvalId}`,
          decision,
          operationId: randomUUID(),
          decidedAt: '2026-07-22T12:01:00.000Z',
          grantExpiresAt: '2026-07-22T13:00:00.000Z',
        });
      const cancel = (approvalId: string, callId: string) =>
        persistence.cancelPendingApprovalForCall({
          taskId: task.id,
          turnId: turn.turnId,
          approvalId,
          callId,
          canceledAt: '2026-07-22T12:01:00.000Z',
        });

      cancel('canceled-first', 'worker-a:call-1');
      for (const decision of ['allow_once', 'allow_task'] as const)
        expect(() => decide('canceled-first', decision)).toThrow('Approval is no longer pending');
      expect(persistence.getApproval(task.id, 'canceled-first')).toMatchObject({
        state: 'canceled',
        decision: null,
        revision: 1,
      });

      decide('decided-first', 'allow_once');
      expect(cancel('decided-first', 'worker-b:call-1')).toBeNull();
      expect(persistence.getApproval(task.id, 'decided-first')).toMatchObject({
        state: 'resolved',
        decision: 'allow_once',
        revision: 1,
      });

      expect(canceledApprovalIds(persistence, task.id)).toEqual(['canceled-first']);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT approval_id FROM permission_one_time_permits').all(),
      ).toEqual([{ approval_id: 'decided-first' }]);
      inspection.close();
      expect(
        persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:01:01.000Z'),
      ).toEqual([]);
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('executing');
      persistence.close();
    });

    it('rolls a cancellation back whole when its event cannot be written', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, { callId: 'worker-a:call-1' }),
      );
      const writer = persistence as unknown as { appendEvent(event: { type: string }): unknown };
      const appendEvent = writer.appendEvent.bind(persistence);
      const append = vi.spyOn(writer, 'appendEvent').mockImplementation((event) => {
        if (event.type === 'approval.canceled') throw new Error('event append failed');
        return appendEvent(event);
      });
      try {
        expect(() =>
          persistence.cancelPendingApprovalForCall({
            taskId: task.id,
            turnId: turn.turnId,
            approvalId: 'approval-1',
            callId: 'worker-a:call-1',
            canceledAt: '2026-07-22T12:01:00.000Z',
          }),
        ).toThrow('event append failed');
      } finally {
        append.mockRestore();
      }

      // Neither the card nor the Turn moved.
      expect(persistence.getApproval(task.id, 'approval-1')).toMatchObject({
        state: 'pending',
        decision: null,
        revision: 0,
      });
      expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
      expect(canceledApprovalIds(persistence, task.id)).toEqual([]);
      persistence.close();
    });

    it("cancels a released Worker call's card end to end and lets the Leader Turn complete", async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const fixture = turnApprovalFixture(persistence, task.id, turn.turnId);
      const stage = () => persistence.snapshot(task.id).activeTurn?.stage;
      // As ipc.ts composes it: the Worker runtime's own signal, or the Worker's release.
      const workerA = new AbortController();
      const workerB = new AbortController();
      const writeA = fixture.call(
        'worker-a:call-1',
        AbortSignal.any([new AbortController().signal, workerA.signal]),
      );
      const writeB = fixture.call(
        'worker-b:call-1',
        AbortSignal.any([new AbortController().signal, workerB.signal]),
      );
      const leaderCall = fixture.call('leader:call-1');
      const cardA = await fixture.cardFor('worker-a:call-1');
      const cardB = await fixture.cardFor('worker-b:call-1');
      const leaderCard = await fixture.cardFor('leader:call-1');
      expect(stage()).toBe('waiting_approval');

      workerA.abort(new Error('Team Worker Turn ended before its managed tool call ran'));

      await expect(writeA).rejects.toThrow('Team Worker Turn ended');
      expect(persistence.getApproval(task.id, cardA.id)).toMatchObject({
        state: 'canceled',
        decision: null,
        revision: 1,
      });
      expect(fixture.published.at(-1)?.event).toMatchObject({
        type: 'approval.canceled',
        approvalId: cardA.id,
      });
      // The other Worker's card and the Leader's own stay pending, so the Turn still waits.
      expect(
        persistence
          .listPendingApprovals(task.id)
          .map(({ id }) => id)
          .sort(),
      ).toEqual([cardB.id, leaderCard.id].sort());
      expect(stage()).toBe('waiting_approval');

      fixture.decide(leaderCard, 'allow_once');
      // Results return in call order, so the Leader's arrives after Worker B's call ends.
      await expect.poll(() => fixture.executions()).toBe(1);
      // One card still open: the Leader Turn can neither synthesize nor complete yet.
      expect(stage()).toBe('waiting_approval');
      expect(() => persistence.changeStage(task.id, turn.turnId, 'synthesizing')).toThrow();

      workerB.abort(new Error('Team Worker Turn ended before its managed tool call ran'));

      await expect(writeB).rejects.toThrow('Team Worker Turn ended');
      await expect(leaderCall).resolves.toBe('ok');
      expect(stage()).toBe('executing');
      persistence.changeStage(task.id, turn.turnId, 'synthesizing');
      expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
        type: 'turn.completed',
        state: 'completed',
      });

      expect(fixture.executions()).toBe(1);
      expect(canceledApprovalIds(persistence, task.id)).toEqual([cardA.id, cardB.id]);
      // The canceled calls end canceled, not denied, and leave no permit or grant.
      for (const callId of ['worker-a:call-1', 'worker-b:call-1'])
        expect(
          fixture.lifecycle.filter((event) => event.callId === callId).map(({ state }) => state),
        ).toEqual(['requested', 'prepared', 'awaiting_approval', 'canceled']);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT approval_id FROM permission_one_time_permits').all(),
      ).toEqual([{ approval_id: leaderCard.id }]);
      expect(inspection.prepare('SELECT COUNT(*) AS count FROM permission_grants').get()).toEqual({
        count: 0,
      });
      inspection.close();
      persistence.close();
    });

    it('cancels the cards a CLI left unanswered when it ends its Turn, and completes the Turn (issue #1170)', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const fixture = turnApprovalFixture(persistence, task.id, turn.turnId);
      const stage = () => persistence.snapshot(task.id).activeTurn?.stage;
      const first = fixture.call('call-1');
      const second = fixture.call('call-2');
      const cardOne = await fixture.cardFor('call-1');
      const cardTwo = await fixture.cardFor('call-2');
      expect(stage()).toBe('waiting_approval');
      // What the CLI's `turn/completed` used to run into while both cards waited.
      expect(() => persistence.changeStage(task.id, turn.turnId, 'synthesizing')).toThrow(
        'Invalid turn transition: waiting_approval -> synthesizing',
      );

      fixture.coordinator.cancelUnansweredForTurn(task.id, turn.turnId);

      // Each waiting call is told its card was canceled and never runs.
      for (const call of [first, second])
        await expect(call).rejects.toThrow('Tool authorization deny: approval_canceled');
      expect(fixture.executions()).toBe(0);
      for (const card of [cardOne, cardTwo])
        expect(persistence.getApproval(task.id, card.id)).toMatchObject({
          state: 'canceled',
          decision: null,
          revision: 1,
        });
      // The cancellations reach the screen, and the cards cannot be decided afterwards.
      expect(
        fixture.published
          .filter(({ event }) => event?.type === 'approval.canceled')
          .map(({ event }) => event?.approvalId),
      ).toEqual([cardOne.id, cardTwo.id]);
      expect(() => fixture.decide(cardOne, 'allow_once')).toThrow();
      expect(stage()).toBe('executing');

      persistence.changeStage(task.id, turn.turnId, 'synthesizing');
      expect(persistence.completeTurn(task.id, turn.turnId, 'completed')).toMatchObject({
        type: 'turn.completed',
        state: 'completed',
      });
      expect(canceledApprovalIds(persistence, task.id)).toEqual([cardOne.id, cardTwo.id]);
      // The Turn ended on its own, not by a stop, so its withdrawn cards are marked (issue #1285).
      expect(persistence.snapshot(task.id).canceledTurnIds).toEqual([]);
      for (const callId of ['call-1', 'call-2'])
        expect(
          fixture.lifecycle.filter((event) => event.callId === callId).map(({ state }) => state),
        ).toEqual(['requested', 'prepared', 'awaiting_approval', 'denied']);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT COUNT(*) AS count FROM permission_one_time_permits').get(),
      ).toEqual({ count: 0 });
      expect(inspection.prepare('SELECT COUNT(*) AS count FROM permission_grants').get()).toEqual({
        count: 0,
      });
      inspection.close();
      persistence.close();
    });

    it('names a stopped Turn whose card was withdrawn in the snapshot, and no other (issue #1285)', async () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      // Stopped with nothing waiting: not named, there is nothing to leave unmarked.
      const bare = startExecutingTurn(persistence, task.id);
      persistence.cancelTurn(task.id, bare.turnId);
      const turn = startExecutingTurn(persistence, task.id);
      const fixture = turnApprovalFixture(persistence, task.id, turn.turnId);
      const call = fixture.call('call-1');
      const card = await fixture.cardFor('call-1');

      persistence.cancelTurn(task.id, turn.turnId);
      fixture.coordinator.turnEnded(task.id, turn.turnId, 'canceled');

      await expect(call).rejects.toThrow('Tool authorization deny');
      expect(fixture.executions()).toBe(0);
      expect(persistence.getApproval(task.id, card.id)).toMatchObject({ state: 'canceled' });
      expect(persistence.snapshot(task.id).canceledTurnIds).toEqual([turn.turnId]);
      persistence.close();
    });

    describe('the next Turn learns which calls were withdrawn unanswered (issue #1303)', () => {
      const notices = (persistence: SqlitePersistenceClient, taskId: string, turnId: string) =>
        persistence
          .prepareContext(taskId, turnId)
          .fragments.filter(({ id }) => id.startsWith(WITHDRAWN_APPROVALS_FRAGMENT_ID_PREFIX));
      /** A Turn that ends on its own after its cards were withdrawn, as the CLI's end does. */
      const turnWithWithdrawnCards = (
        persistence: SqlitePersistenceClient,
        taskId: string,
        cards: readonly Record<string, unknown>[],
      ) => {
        const turn = startExecutingTurn(persistence, taskId);
        for (const card of cards) {
          const request = approvalRequest(taskId, turn.turnId, card);
          persistence.requestApproval(request);
          persistence.cancelPendingApprovalForCall({
            taskId,
            turnId: turn.turnId,
            approvalId: request.id,
            callId: request.callId,
            canceledAt: '2026-07-22T12:01:00.000Z',
          });
        }
        persistence.changeStage(taskId, turn.turnId, 'synthesizing');
        persistence.completeTurn(taskId, turn.turnId, 'completed');
        return turn;
      };

      it('names the withdrawn calls once, in the next Turn only, and whose Worker asked', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const first = turnWithWithdrawnCards(persistence, task.id, [
          {},
          {
            id: 'approval-2',
            callId: 'call-2',
            challenge: 'challenge-2',
            display: {
              target: '/workspace/worker.txt',
              impact: 'Writes one workspace file',
              execution: 'Write /workspace/worker.txt',
              requester: { label: 'backend' },
            },
          },
        ]);

        const second = persistence.startTurn(task.id, 'next');
        const [notice, ...others] = notices(persistence, task.id, second.turnId);
        expect(others).toEqual([]);
        expect(notice).toMatchObject({
          id: `${WITHDRAWN_APPROVALS_FRAGMENT_ID_PREFIX}${first.turnId}`,
          source: 'background',
          trust: 'assistant',
          messageId: null,
        });
        expect(notice?.content).toContain('In the previous Turn, these calls were NOT run');
        expect(notice?.content).toContain('- "write_file" on "/workspace/file.txt"\n');
        expect(notice?.content).toContain(
          '- "write_file" on "/workspace/worker.txt" (asked by the Worker "backend")\n',
        );
        // Sealed with the Turn: read again, it is the same notice.
        expect(notices(persistence, task.id, second.turnId)).toEqual([notice]);

        finishTurn(persistence, task.id, second.turnId);
        const third = persistence.startTurn(task.id, 'and then');
        expect(notices(persistence, task.id, third.turnId)).toEqual([]);
        persistence.close();
      });

      it('says nothing of the cards of a Turn the user stopped', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        persistence.requestApproval(approvalRequest(task.id, turn.turnId));
        persistence.cancelTurn(task.id, turn.turnId);
        expect(persistence.getApproval(task.id, 'approval-1')).toMatchObject({ state: 'canceled' });

        const next = persistence.startTurn(task.id, 'next');
        expect(notices(persistence, task.id, next.turnId)).toEqual([]);
        persistence.close();
      });

      it('names at most five calls and counts the rest', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        turnWithWithdrawnCards(
          persistence,
          task.id,
          Array.from({ length: 7 }, (_, index) => ({
            id: `approval-${index + 1}`,
            callId: `call-${index + 1}`,
            challenge: `challenge-${index + 1}`,
            requestedAt: `2026-07-22T12:00:0${index}.000Z`,
            display: {
              target: `/workspace/${index + 1}.txt`,
              impact: 'Writes one workspace file',
              execution: `Write /workspace/${index + 1}.txt`,
            },
          })),
        );

        const next = persistence.startTurn(task.id, 'next');
        const content = notices(persistence, task.id, next.turnId)[0]?.content ?? '';
        for (const index of [1, 2, 3, 4, 5]) expect(content).toContain(`/workspace/${index}.txt`);
        expect(content).not.toContain('/workspace/6.txt');
        expect(content).toContain('- …and 2 more');
        persistence.close();
      });

      it('adds nothing when the previous Turn withdrew no card', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        // Answered, not withdrawn.
        const request = approvalRequest(task.id, turn.turnId);
        const card = persistence.requestApproval(request);
        persistence.resolveApproval({
          taskId: task.id,
          approvalId: card.approval.id,
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge: request.challenge,
          decision: 'deny',
          decidedAt: '2026-07-22T12:01:00.000Z',
          operationId: 'operation-1',
        });
        persistence.changeStage(task.id, turn.turnId, 'synthesizing');
        persistence.completeTurn(task.id, turn.turnId, 'completed');

        const next = persistence.startTurn(task.id, 'next');
        const fragments = persistence.prepareContext(task.id, next.turnId).fragments;
        expect(fragments.map(({ source }) => source)).not.toContain('background');
        expect(notices(persistence, task.id, next.turnId)).toEqual([]);
        persistence.close();
      });
    });

    it('keeps the card pending and refuses a late allow when the cancellation cannot be saved', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const fixture = turnApprovalFixture(persistence, task.id, turn.turnId);
      const worker = new AbortController();
      const write = fixture.call('worker-a:call-1', worker.signal);
      const card = await fixture.cardFor('worker-a:call-1');
      const cancel = vi
        .spyOn(persistence, 'cancelPendingApprovalForCall')
        .mockImplementation(() => {
          throw new Error('database is locked');
        });
      const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
      try {
        worker.abort(new Error('Team Worker Turn ended before its managed tool call ran'));

        // The Worker call still stops, and nothing claims the card is gone.
        await expect(write).rejects.toThrow('Team Worker Turn ended');
        expect(cancel).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledOnce();
        expect(persistence.getApproval(task.id, card.id)).toMatchObject({
          state: 'pending',
          decision: null,
          revision: 0,
        });
        expect(persistence.snapshot(task.id).activeTurn?.stage).toBe('waiting_approval');
        expect(
          fixture.published.filter(({ event }) => event?.type === 'approval.canceled'),
        ).toEqual([]);
        // A late allow on the card left behind mints nothing for the call that is gone.
        for (const decision of ['allow_once', 'allow_task'] as const)
          expect(() => fixture.decide(card, decision)).toThrow('APPROVAL_CANCELED');
        expect(persistence.getApproval(task.id, card.id)).toMatchObject({ state: 'pending' });
        const inspection = new Database(path, { readonly: true });
        expect(
          inspection.prepare('SELECT COUNT(*) AS count FROM permission_one_time_permits').get(),
        ).toEqual({ count: 0 });
        expect(inspection.prepare('SELECT COUNT(*) AS count FROM permission_grants').get()).toEqual(
          { count: 0 },
        );
        inspection.close();
        expect(fixture.executions()).toBe(0);
      } finally {
        cancel.mockRestore();
        warn.mockRestore();
      }

      // The existing Turn cancellation still settles the card.
      persistence.cancelTurn(task.id, turn.turnId);
      expect(persistence.getApproval(task.id, card.id)).toMatchObject({
        state: 'canceled',
        decision: null,
      });
      persistence.close();
    });

    it('lists pending approvals after restart without losing their immutable binding', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(approvalRequest(task.id, turn.turnId));
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listPendingApprovals(task.id)).toEqual([
        expect.objectContaining({
          id: 'approval-1',
          turnId: turn.turnId,
          callId: 'call-1',
          runtimeInstanceId: 'runtime-1',
          toolCatalogDigest: 'a'.repeat(64),
          schemaDigest: 'b'.repeat(64),
          specDigest: 'c'.repeat(64),
          state: 'pending',
          revision: 0,
        }),
      ]);
      expect(reopened.snapshot(task.id).activeTurn).toMatchObject({
        turnId: turn.turnId,
        stage: 'waiting_approval',
      });
      reopened.close();
    });

    it('persists the complete security-critical execution display without truncation', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const execution = JSON.stringify({ executable: '/usr/bin/tool', argv: ['x'.repeat(8_000)] });

      persistence.requestApproval(
        approvalRequest(task.id, turn.turnId, {
          display: { target: '/usr/bin/tool', impact: 'process', execution },
        }),
      );

      expect(persistence.getApproval(task.id, 'approval-1').execution).toBe(execution);
      persistence.close();
    });

    it('resolves allow-once, task grant, and deny without failing the Turn', () => {
      const decisions = ['allow_once', 'allow_task', 'deny'] as const;
      for (const [index, decision] of decisions.entries()) {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        const approvalId = `approval-${index + 1}`;
        const challenge = `challenge-${index + 1}`;
        persistence.requestApproval(
          approvalRequest(task.id, turn.turnId, { id: approvalId, challenge }),
        );

        const resolved = persistence.resolveApproval({
          taskId: task.id,
          approvalId,
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge,
          decision,
          operationId: `resolve-${decision}`,
          decidedAt: '2026-07-22T12:01:00.000Z',
          grantExpiresAt: '2026-07-22T13:00:00.000Z',
        });

        expect(resolved.approval).toMatchObject({
          id: approvalId,
          state: 'resolved',
          decision,
          revision: 1,
        });
        expect(resolved.event).toMatchObject({
          type: 'approval.resolved',
          approvalId,
          decision,
          seq: 7,
        });
        expect(persistence.snapshot(task.id).activeTurn).toMatchObject({
          turnId: turn.turnId,
          stage: 'executing',
        });

        if (decision === 'allow_once') {
          expect(resolved.oneTimePermitToken).toEqual(expect.any(String));
          expect(() =>
            persistence.consumePermissionOneTimeToken(
              task.id,
              resolved.oneTimePermitToken!,
              0,
              '2026-07-22T12:01:01.000Z',
              {
                approvalId,
                turnId: turn.turnId,
                callId: 'forged-call',
                subjectId: 'leader',
                specDigest: 'c'.repeat(64),
              },
            ),
          ).toThrow('One-time permit binding mismatch');
          expect(
            persistence.consumePermissionOneTimeToken(
              task.id,
              resolved.oneTimePermitToken!,
              0,
              '2026-07-22T12:01:01.000Z',
              {
                approvalId,
                turnId: turn.turnId,
                callId: 'call-1',
                subjectId: 'leader',
                specDigest: 'c'.repeat(64),
              },
            ),
          ).toBe(true);
          expect(
            persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:01:01.000Z'),
          ).toEqual([]);
        } else if (decision === 'allow_task') {
          expect(resolved.oneTimePermitToken).toBeUndefined();
          expect(
            persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:01:01.000Z'),
          ).toEqual([
            expect.objectContaining({
              scope: 'task',
              capability: 'workspace.write',
              executionSpecDigest: 'c'.repeat(64),
              policyEpoch: 0,
            }),
          ]);
        } else {
          expect(resolved.oneTimePermitToken).toBeUndefined();
          expect(
            persistence.listPermissionGrants(task.id, 'leader', '2026-07-22T12:01:01.000Z'),
          ).toEqual([]);
        }
        persistence.close();
      }
    });

    it('binds resolution to task, turn, revision, and a single-use challenge', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const otherTask = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(approvalRequest(task.id, turn.turnId));
      const base = {
        taskId: task.id,
        approvalId: 'approval-1',
        expectedTurnId: turn.turnId,
        expectedRevision: 0,
        challenge: 'challenge-1',
        decision: 'deny' as const,
        operationId: 'resolve-1',
        decidedAt: '2026-07-22T12:01:00.000Z',
      };

      expect(() => persistence.resolveApproval({ ...base, taskId: otherTask.id })).toThrow(
        'Approval does not belong to this Task',
      );
      expect(() => persistence.resolveApproval({ ...base, expectedTurnId: 'stale-turn' })).toThrow(
        'Approval Turn changed',
      );
      expect(() => persistence.resolveApproval({ ...base, expectedRevision: 1 })).toThrow(
        'Approval revision changed',
      );
      expect(() => persistence.resolveApproval({ ...base, challenge: 'wrong-challenge' })).toThrow(
        'Approval challenge mismatch',
      );
      expect(persistence.listPendingApprovals(task.id)).toHaveLength(1);

      const first = persistence.resolveApproval(base);
      expect(persistence.resolveApproval(base)).toEqual(first);
      expect(() =>
        persistence.resolveApproval({ ...base, operationId: 'resolve-2', decision: 'allow_once' }),
      ).toThrow('Approval is already resolved');
      expect(
        persistence.listEventsAfter(task.id, 0).filter(({ type }) => type === 'approval.resolved'),
      ).toHaveLength(1);
      persistence.close();
    });

    it('expires stale responses and invalidates pending approval after a policy epoch change', () => {
      const { persistence } = createPersistence();
      const expiredTask = persistence.createTask();
      const expiredTurn = startExecutingTurn(persistence, expiredTask.id);
      persistence.requestApproval(approvalRequest(expiredTask.id, expiredTurn.turnId));
      const expired = persistence.resolveApproval({
        taskId: expiredTask.id,
        approvalId: 'approval-1',
        expectedTurnId: expiredTurn.turnId,
        expectedRevision: 0,
        challenge: 'challenge-1',
        decision: 'allow_once',
        operationId: 'resolve-expired',
        decidedAt: '2026-07-22T12:06:00.000Z',
      });
      expect(expired.approval).toMatchObject({ state: 'expired', decision: null, revision: 1 });
      expect(expired.event).toMatchObject({ type: 'approval.expired' });
      expect(expired.oneTimePermitToken).toBeUndefined();

      const staleTask = persistence.createTask();
      const staleTurn = startExecutingTurn(persistence, staleTask.id);
      persistence.requestApproval(
        approvalRequest(staleTask.id, staleTurn.turnId, {
          id: 'approval-stale',
          challenge: 'challenge-stale',
        }),
      );
      persistence.setAccessPreset(staleTask.id, 'auto', 0);
      const stale = persistence.resolveApproval({
        taskId: staleTask.id,
        approvalId: 'approval-stale',
        expectedTurnId: staleTurn.turnId,
        expectedRevision: 0,
        challenge: 'challenge-stale',
        decision: 'allow_task',
        operationId: 'resolve-stale',
        decidedAt: '2026-07-22T12:01:00.000Z',
      });
      expect(stale.approval).toMatchObject({ state: 'stale', decision: null, revision: 1 });
      expect(stale.event).toMatchObject({ type: 'approval.stale' });
      expect(
        persistence.listPermissionGrants(staleTask.id, 'leader', '2026-07-22T12:01:01.000Z'),
      ).toEqual([]);
      expect(persistence.listPendingApprovals(staleTask.id)).toEqual([]);

      const pushedTask = persistence.createTask();
      const pushedTurn = startExecutingTurn(persistence, pushedTask.id);
      persistence.requestApproval(
        approvalRequest(pushedTask.id, pushedTurn.turnId, {
          id: 'approval-pushed-stale',
          challenge: 'challenge-pushed-stale',
        }),
      );
      persistence.setAccessPreset(pushedTask.id, 'auto', 0);
      const pushed = persistence.invalidatePendingApprovalsForTask(
        pushedTask.id,
        1,
        '2026-07-22T12:01:00.000Z',
      );
      expect(pushed).toHaveLength(1);
      expect(pushed[0]).toMatchObject({
        approval: { state: 'stale', decision: null, revision: 1 },
        event: { type: 'approval.stale' },
      });
      expect(persistence.snapshot(pushedTask.id).activeTurn).toMatchObject({
        stage: 'executing',
      });
      persistence.close();
    });

    it('cancels every pending approval before publishing Turn cancellation', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(approvalRequest(task.id, turn.turnId));

      const canceled = persistence.cancelTurn(task.id, turn.turnId);

      expect(canceled).toMatchObject({ type: 'turn.completed', state: 'canceled', seq: 8 });
      expect(persistence.getApproval(task.id, 'approval-1')).toMatchObject({
        state: 'canceled',
        decision: null,
        revision: 1,
      });
      expect(persistence.listPendingApprovals(task.id)).toEqual([]);
      expect(
        persistence.listEventsAfter(task.id, 5).map((event) => [event.type, event.seq]),
      ).toEqual([
        ['approval.requested', 6],
        ['approval.canceled', 7],
        ['turn.completed', 8],
      ]);
      expect(() =>
        persistence.resolveApproval({
          taskId: task.id,
          approvalId: 'approval-1',
          expectedTurnId: turn.turnId,
          expectedRevision: 0,
          challenge: 'challenge-1',
          decision: 'allow_once',
          operationId: 'late-response',
          decidedAt: '2026-07-22T12:01:00.000Z',
        }),
      ).toThrow('Approval is no longer pending');
      persistence.close();
    });

    it('replays approval lifecycle events in the task sequence after restart', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      persistence.requestApproval(approvalRequest(task.id, turn.turnId));
      persistence.resolveApproval({
        taskId: task.id,
        approvalId: 'approval-1',
        expectedTurnId: turn.turnId,
        expectedRevision: 0,
        challenge: 'challenge-1',
        decision: 'deny',
        operationId: 'resolve-deny',
        decidedAt: '2026-07-22T12:01:00.000Z',
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(
        reopened.listEventsAfter(task.id, 5).map((event) => ({
          type: event.type,
          seq: event.seq,
          approvalId: 'approvalId' in event ? event.approvalId : undefined,
        })),
      ).toEqual([
        { type: 'approval.requested', seq: 6, approvalId: 'approval-1' },
        { type: 'approval.resolved', seq: 7, approvalId: 'approval-1' },
      ]);
      expect(reopened.getApproval(task.id, 'approval-1')).toMatchObject({
        state: 'resolved',
        decision: 'deny',
        revision: 1,
      });
      reopened.close();
    });

    it('persists permission audit trace and reviewer evidence', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      persistence.recordPermissionAudit(
        task.id,
        {
          taskId: task.id,
          subjectId: 'leader',
          capability: 'network.fetch',
          resource: { kind: 'network', origin: 'https://example.test' },
          operation: 'fetch',
          providerEgress: 'none',
          sandboxProfile: 'read-only',
          executionSpecDigest: 'a'.repeat(64),
          reviewerInputDigest: 'b'.repeat(64),
          risk: 'medium',
        },
        {
          decision: 'deny',
          reason: 'reviewer_timeout',
          policyEpoch: 2,
          evaluationTrace: ['managed-deny', 'reviewer', 'execution-revalidation'],
          reviewerAudit: {
            reviewRequestId: 'review-audit-1',
            turnId: 'turn-audit-1',
            callId: 'call-audit-1',
            requestFingerprint: 'c'.repeat(64),
            executionSpecDigest: 'a'.repeat(64),
            policyEpoch: 2,
            model: 'reviewer-v1',
            templateVersion: '1',
            inputDigest: 'b'.repeat(64),
            decision: 'timeout',
          },
        },
      );
      const inspection = new Database(path, { readonly: true });
      const row = inspection.prepare('SELECT * FROM permission_audit').get() as {
        decision: string;
        reason: string;
        evaluation_trace_json: string;
        reviewer_json: string;
      };
      expect(row).toMatchObject({ decision: 'deny', reason: 'reviewer_timeout' });
      expect(JSON.parse(row.evaluation_trace_json)).toEqual([
        'managed-deny',
        'reviewer',
        'execution-revalidation',
      ]);
      expect(JSON.parse(row.reviewer_json)).toMatchObject({
        model: 'reviewer-v1',
        decision: 'timeout',
        requestFingerprint: 'c'.repeat(64),
      });
      expect(row.reviewer_json).not.toContain('https://example.test');
      inspection.close();
      persistence.close();
    });

    it('atomically commits reviewer authority, audit, bound permit, and UI event', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const request = {
        taskId: task.id,
        subjectId: 'tool:builtin:read',
        capability: 'workspace.read' as const,
        resource: { kind: 'external' as const, target: 'fixture' },
        operation: 'read' as const,
        providerEgress: 'none' as const,
        sandboxProfile: 'read-only' as const,
        executionSpecDigest: 'd'.repeat(64),
        reviewerInputDigest: 'e'.repeat(64),
        risk: 'low' as const,
      };
      const reviewRequestId = 'review-atomic-1';
      const token = 'reviewer-token-atomic-1';
      const evaluation = {
        decision: 'allow_once' as const,
        reason: 'safe_read_only',
        policyEpoch: 0,
        evaluationTrace: ['reviewer' as const],
        permit: {
          taskId: task.id,
          subjectId: request.subjectId,
          capability: request.capability,
          operation: request.operation,
          resourceIdentity: 'external:fixture',
          executionSpecDigest: request.executionSpecDigest,
          policyEpoch: 0,
          expiresAt: '2099-01-01T00:00:00.000Z',
          source: 'reviewer_allow_once' as const,
          oneTimeToken: token,
          reviewRequestId,
          turnId: turn.turnId,
          callId: 'call-atomic-1',
        },
        reviewerAudit: {
          reviewRequestId,
          turnId: turn.turnId,
          callId: 'call-atomic-1',
          requestFingerprint: 'f'.repeat(64),
          executionSpecDigest: request.executionSpecDigest,
          policyEpoch: 0,
          model: 'builtin-deterministic-risk-v1',
          templateVersion: '1',
          inputDigest: request.reviewerInputDigest,
          decision: 'allow_once' as const,
        },
      };
      const autoDecision = {
        id: 'auto-atomic-1',
        taskId: task.id,
        turnId: turn.turnId,
        callId: 'call-atomic-1',
        reviewRequestId,
        capability: request.capability,
        source: 'reviewer' as const,
        decision: 'allow_once' as const,
        outcome: 'allow_once',
        reason: 'safe_read_only',
        risk: 'low' as const,
        model: 'builtin-deterministic-risk-v1',
        templateVersion: '1',
        requestFingerprint: 'f'.repeat(64),
        executionSpecDigest: request.executionSpecDigest,
        inputDigest: request.reviewerInputDigest,
        policyEpoch: 0,
        createdAt: '2026-07-23T00:00:00.000Z',
      };

      expect(() =>
        persistence.commitPermissionEvaluation(task.id, request, evaluation, {
          ...autoDecision,
          capability: 'invalid-capability' as never,
        }),
      ).toThrow();
      const inspection = new Database(path, { readonly: true });
      expect(inspection.prepare('SELECT count(*) AS count FROM permission_audit').get()).toEqual({
        count: 0,
      });
      expect(
        inspection.prepare('SELECT count(*) AS count FROM permission_one_time_permits').get(),
      ).toEqual({ count: 0 });
      expect(
        inspection.prepare('SELECT count(*) AS count FROM auto_permission_decisions').get(),
      ).toEqual({ count: 0 });
      inspection.close();

      expect(
        persistence.commitPermissionEvaluation(task.id, request, evaluation, autoDecision),
      ).toMatchObject({ type: 'permission.auto_decided', autoDecision });
      expect(() =>
        persistence.consumePermissionOneTimeToken(task.id, token, 0, new Date().toISOString(), {
          reviewRequestId,
          turnId: 'wrong-turn',
          callId: 'call-atomic-1',
          subjectId: request.subjectId,
          specDigest: request.executionSpecDigest,
        }),
      ).toThrow('One-time permit binding mismatch');
      expect(
        persistence.consumePermissionOneTimeToken(task.id, token, 0, new Date().toISOString(), {
          reviewRequestId,
          turnId: turn.turnId,
          callId: 'call-atomic-1',
          subjectId: request.subjectId,
          specDigest: request.executionSpecDigest,
        }),
      ).toBe(true);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listAutoPermissionDecisions(task.id)).toEqual([autoDecision]);
      reopened.close();
    });

    describe('Auto decision counts and kept rows (issue #863)', () => {
      function recordAutoDecisions(persistence: SqlitePersistenceClient, taskId: string) {
        const request = {
          taskId,
          subjectId: 'tool:builtin:read',
          capability: 'workspace.read' as const,
          resource: { kind: 'external' as const, target: 'fixture' },
          operation: 'read' as const,
          providerEgress: 'none' as const,
          sandboxProfile: 'read-only' as const,
          executionSpecDigest: 'd'.repeat(64),
          reviewerInputDigest: 'e'.repeat(64),
          risk: 'low' as const,
        };
        return (index: number, turnId: string, decision: 'allow' | 'allow_once' | 'deny') =>
          persistence.commitPermissionEvaluation(
            taskId,
            request,
            { decision, reason: 'fixture', policyEpoch: 0, evaluationTrace: ['approval-policy'] },
            {
              id: `auto-count-${index}`,
              taskId,
              turnId,
              callId: `call-count-${index}`,
              reviewRequestId: `review-count-${index}`,
              capability: request.capability,
              source: 'policy',
              decision,
              outcome: decision,
              reason: 'fixture',
              risk: 'low',
              model: 'fixture',
              templateVersion: '1',
              requestFingerprint: 'f'.repeat(64),
              executionSpecDigest: request.executionSpecDigest,
              inputDigest: request.reviewerInputDigest,
              policyEpoch: 0,
              createdAt: '2026-10-18T00:00:00.000Z',
            },
          )!;
      }

      it('restores denials past a stream of allows and counts every decision per Turn', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        const record = recordAutoDecisions(persistence, task.id);
        for (let index = 0; index < 2; index += 1) record(index, turn.turnId, 'deny');
        record(2, turn.turnId, 'allow_once');
        let lastSeq = 0;
        for (let index = 3; index < 253; index += 1)
          lastSeq = record(index, turn.turnId, 'allow').seq;

        const restored = persistence.listAutoPermissionDecisions(task.id);
        expect(restored.filter(({ decision }) => decision === 'deny').map(({ id }) => id)).toEqual([
          'auto-count-0',
          'auto-count-1',
        ]);
        expect(restored.filter(({ decision }) => decision !== 'deny')).toHaveLength(200);
        expect(restored.map(({ id }) => id)).toEqual(
          [...restored]
            .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
            .map(({ id }) => id),
        );
        expect(restored.at(-1)?.id).toBe('auto-count-252');
        const counts = [{ turnId: turn.turnId, allow: 250, allowOnce: 1, deny: 2 }];
        expect(persistence.countAutoPermissionDecisions(task.id)).toEqual(counts);
        // The snapshot carries the same counts, read together with the lastSeq they cover.
        const snapshot = persistence.snapshot(task.id);
        expect(snapshot.autoDecisionCounts).toEqual(counts);
        // ...and the kept rows, so a denial recorded before the snapshot is in its rows too.
        expect(snapshot.autoDecisions).toEqual(restored);
        expect(snapshot.autoDecisions.filter(({ decision }) => decision === 'deny')).toHaveLength(
          2,
        );
        expect(snapshot.lastSeq).toBeGreaterThanOrEqual(lastSeq);
        persistence.close();
      });

      it('reads counts and kept rows by key, never by scanning the history', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const turn = startExecutingTurn(persistence, task.id);
        const record = recordAutoDecisions(persistence, task.id);
        for (let index = 0; index < 30; index += 1)
          record(index, turn.turnId, index % 10 === 0 ? 'deny' : 'allow');
        persistence.close();

        const raw = new Database(path, { readonly: true });
        try {
          const plan = (sql: string, ...args: string[]) =>
            (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(
              ({ detail }) => detail,
            );
          const listPlan = plan(AUTO_DECISION_LIST_SQL, task.id, task.id, task.id);
          const tallyPlan = plan(AUTO_DECISION_TALLY_SQL, task.id);
          const tableScan =
            /^SCAN (auto_permission_decision_events|auto_permission_decision_tallies|turn_events|event)\b/u;
          expect(listPlan.filter((detail) => tableScan.test(detail))).toEqual([]);
          expect(tallyPlan.filter((detail) => tableScan.test(detail))).toEqual([]);
          expect(listPlan.join('\n')).toMatch(/SEARCH auto_permission_decision_events/u);
          expect(listPlan.join('\n')).toMatch(/SEARCH event USING INDEX/u);
          expect(tallyPlan.join('\n')).toMatch(/SEARCH auto_permission_decision_tallies/u);
        } finally {
          raw.close();
        }
      });

      it('backfills the counts and keys of decisions recorded before v103', () => {
        const fixture = createPersistence();
        const task = fixture.persistence.createTask();
        const first = startExecutingTurn(fixture.persistence, task.id);
        const record = recordAutoDecisions(fixture.persistence, task.id);
        record(0, first.turnId, 'deny');
        for (let index = 1; index < 205; index += 1) record(index, first.turnId, 'allow');
        const counts = fixture.persistence.countAutoPermissionDecisions(task.id);
        const kept = fixture.persistence.listAutoPermissionDecisions(task.id);
        fixture.persistence.close();

        const old = new Database(fixture.path);
        old.exec(`
          DROP TABLE auto_permission_decision_tallies;
          DROP TABLE auto_permission_decision_events;
          DELETE FROM schema_migrations WHERE version = 103;
        `);
        old.close();

        const migrated = new SqlitePersistenceClient(fixture.path, verifyTestNativeSession);
        expect(migrated.countAutoPermissionDecisions(task.id)).toEqual(counts);
        expect(counts).toEqual([{ turnId: first.turnId, allow: 204, allowOnce: 0, deny: 1 }]);
        expect(migrated.listAutoPermissionDecisions(task.id)).toEqual(kept);
        expect(kept[0]?.id).toBe('auto-count-0');
        // New decisions after the upgrade keep counting from the backfilled values.
        recordAutoDecisions(migrated, task.id)(999, first.turnId, 'deny');
        expect(migrated.countAutoPermissionDecisions(task.id)).toEqual([
          { turnId: first.turnId, allow: 204, allowOnce: 0, deny: 2 },
        ]);
        migrated.close();
      });
    });

    it('publishes context usage around audit-only compaction without changing displayed history', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      persistence.setGoal(task.id, 'Keep the answer deterministic');
      const original = 'x'.repeat(76_803);
      const readDiff = vi.spyOn(persistence, 'getTurnDiff');
      const projection = persistence.previewTurn(task.id, original, [], []);
      const diffReads = readDiff.mock.calls.length;
      readDiff.mockRestore();
      const projectedEvents = persistence.listEventsAfter(task.id, 0);
      const started = persistence.startTurn(task.id, original);
      const prepared = persistence.prepareContext(task.id, started.turnId);
      expect(projection.context.compacted).toBe(true);
      expect(diffReads).toBe(0);
      expect(projectedEvents).toEqual([]);
      expect(projection.context.fragments.map((f) => f.content)).toEqual(
        prepared.fragments.map((f) => f.content),
      );

      expect(prepared.compacted).toBe(true);
      expect(started.contextUsageEvents.map((event) => [event.type, event.seq])).toEqual([
        ['context.usage', 2],
        ['context.usage', 4],
      ]);
      expect(persistence.listMessages(task.id)).toHaveLength(1);
      expect(persistence.listMessages(task.id)[0]?.content).toBe(original);
      expect(
        persistence.listEventsAfter(task.id, 0).map((event) => [event.type, event.seq]),
      ).toEqual([
        ['turn.accepted', 1],
        ['context.usage', 2],
        ['context.usage', 4],
      ]);
      expect(persistence.snapshot(task.id)).toMatchObject({
        lastSeq: 4,
        contextUsage:
          started.contextUsageEvents[1]?.type === 'context.usage'
            ? started.contextUsageEvents[1].usage
            : undefined,
      });
      persistence.close();

      const db = new Database(path, { readonly: true });
      expect(
        db
          .prepare("SELECT COUNT(*) AS count FROM turn_events WHERE type = 'context.compacted'")
          .get(),
      ).toEqual({ count: 1 });
      expect(
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM context_fragments WHERE superseded_by_compaction_id IS NOT NULL',
          )
          .get(),
      ).toEqual({ count: 1 });
      db.close();
    });

    it('knows who wrote each part of a compaction, also after a restart', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const first = startExecutingTurn(persistence, task.id);
      persistence.appendDelta(task.id, first.turnId, 'answer', 'answer of the model');
      persistence.changeStage(task.id, first.turnId, 'synthesizing');
      persistence.completeTurn(task.id, first.turnId, 'completed');
      const started = persistence.startTurn(task.id, 'x'.repeat(76_803));
      const compactionOf = (from: typeof persistence) =>
        from
          .prepareContext(task.id, started.turnId)
          .fragments.find(({ source }) => source === 'compaction')!;
      const compaction = compactionOf(persistence);
      expect(compaction.parts?.filter(({ trust }) => trust !== 'system')).toEqual([
        { trust: 'user', content: expect.any(String) },
        { trust: 'assistant', content: 'answer of the model' },
        { trust: 'user', content: 'x'.repeat(80) },
      ]);
      expect(compaction.parts?.map(({ content }) => content).join('')).toBe(compaction.content);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(compactionOf(reopened)).toEqual(compaction);
      reopened.close();
    });

    it('delivers a restart-durable background completion exactly once at a safe Turn boundary', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const owner = startExecutingTurn(persistence, task.id);
      persistence.createBackgroundActivity({
        id: 'activity-durable',
        taskId: task.id,
        ownerThreadId: task.id,
        ownerTurnId: owner.turnId,
        kind: 'command',
        wakePolicy: 'nextSafePoint',
        requiredCapabilities: ['shell.execute'],
        volumeQuotaBytes: 64_000,
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      persistence.transitionBackgroundActivity(
        'activity-durable',
        'running',
        '2026-07-23T00:00:01.000Z',
      );
      persistence.changeStage(task.id, owner.turnId, 'synthesizing');
      persistence.completeTurn(task.id, owner.turnId, 'completed');
      const completion = persistence.completeBackgroundActivity({
        activityId: 'activity-durable',
        completionId: 'completion-durable',
        outcome: 'completed',
        payload: 'background \u001b[31mresult\u001b[0m password=hunter2',
        outputCursor: 42,
        completedAt: '2026-07-23T00:00:02.000Z',
      });
      expect(completion.state).toBe('persisted');
      expect(completion).toMatchObject({
        outputCursor: 42,
        payload: 'background result password=[REDACTED]',
      });
      expect(
        persistence.completeBackgroundActivity({
          activityId: 'activity-durable',
          completionId: 'completion-durable',
          outcome: 'completed',
          payload: 'background \u001b[31mresult\u001b[0m password=hunter2',
          outputCursor: 42,
          completedAt: '2026-07-23T00:00:02.000Z',
        }),
      ).toEqual(completion);
      expect(() =>
        persistence.completeBackgroundActivity({
          activityId: 'activity-durable',
          completionId: 'completion-durable',
          outcome: 'completed',
          payload: 'conflicting replay',
          outputCursor: 42,
          completedAt: '2026-07-23T00:00:02.000Z',
        }),
      ).toThrow(OperationConflictError);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.initializeMutationRecovery('restart-holder', '2026-07-23T00:01:00.000Z');
      expect(reopened.listBackgroundCompletions(task.id)[0]).toMatchObject({
        state: 'quarantined',
        targetTurnId: null,
      });
      reopened.startTurn(task.id, 'crash before runtime acknowledgement');
      expect(reopened.listBackgroundCompletions(task.id)[0]).toMatchObject({
        state: 'quarantined',
        targetTurnId: null,
      });
      expect(reopened.interruptActiveTurns()).toBe(1);
      expect(reopened.listBackgroundCompletions(task.id)[0]).toMatchObject({
        state: 'quarantined',
        targetTurnId: null,
      });
      const target = reopened.startTurn(task.id, 'consume completion');
      const prepared = reopened.prepareContext(task.id, target.turnId);
      expect(prepared.fragments.some(({ id }) => id === 'completion-durable')).toBe(false);
      expect(reopened.listBackgroundCompletions(task.id)[0]?.state).toBe('quarantined');
      reopened.close();
    });

    it('rolls back completion attachment when TurnAccepted cannot commit', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const owner = startExecutingTurn(persistence, task.id);
      persistence.createBackgroundActivity({
        id: 'activity-atomic',
        taskId: task.id,
        ownerThreadId: task.id,
        ownerTurnId: owner.turnId,
        kind: 'monitor',
        wakePolicy: 'immediate',
        requiredCapabilities: ['workspace.read'],
        volumeQuotaBytes: 10_000,
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      persistence.transitionBackgroundActivity(
        'activity-atomic',
        'running',
        '2026-07-23T00:00:01.000Z',
      );
      persistence.changeStage(task.id, owner.turnId, 'synthesizing');
      persistence.completeTurn(task.id, owner.turnId, 'completed');
      persistence.completeBackgroundActivity({
        activityId: 'activity-atomic',
        completionId: 'completion-atomic',
        outcome: 'completed',
        payload: 'atomic result',
        outputCursor: 1,
        completedAt: '2026-07-23T00:00:02.000Z',
      });
      persistence.close();

      const db = new Database(path);
      db.exec(`CREATE TRIGGER reject_turn_accepted BEFORE INSERT ON turn_events
        WHEN NEW.type = 'turn.accepted' BEGIN SELECT RAISE(ABORT, 'forced turn failure'); END;`);
      db.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(() => reopened.startTurn(task.id, 'must roll back')).toThrow('forced turn failure');
      expect(reopened.listBackgroundCompletions(task.id)[0]).toMatchObject({
        state: 'persisted',
        targetTurnId: null,
      });
      expect(reopened.listMessages(task.id)).toHaveLength(1);
      reopened.close();
    });

    it('keeps manual completions pending and quarantines stale context epochs', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask();
      const owner = startExecutingTurn(persistence, task.id);
      persistence.createBackgroundActivity({
        id: 'activity-manual',
        taskId: task.id,
        ownerThreadId: task.id,
        ownerTurnId: owner.turnId,
        kind: 'scheduler',
        wakePolicy: 'manual',
        requiredCapabilities: [],
        volumeQuotaBytes: 10_000,
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      persistence.transitionBackgroundActivity(
        'activity-manual',
        'running',
        '2026-07-23T00:00:01.000Z',
      );
      persistence.changeStage(task.id, owner.turnId, 'synthesizing');
      persistence.completeTurn(task.id, owner.turnId, 'completed');
      persistence.completeBackgroundActivity({
        activityId: 'activity-manual',
        completionId: 'completion-manual',
        outcome: 'completed',
        payload: 'manual result',
        outputCursor: 1,
        completedAt: '2026-07-23T00:00:02.000Z',
      });
      const first = persistence.startTurn(task.id, 'manual stays pending');
      expect(persistence.listBackgroundCompletions(task.id)[0]?.state).toBe('persisted');
      persistence.changeStage(task.id, first.turnId, 'understanding');
      persistence.changeStage(task.id, first.turnId, 'planning');
      persistence.changeStage(task.id, first.turnId, 'executing');
      persistence.changeStage(task.id, first.turnId, 'synthesizing');
      persistence.completeTurn(task.id, first.turnId, 'completed');
      persistence.releaseBackgroundCompletion('completion-manual');
      persistence.setGoal(task.id, 'new context epoch');
      expect(persistence.listBackgroundCompletions(task.id)[0]).toMatchObject({
        state: 'quarantined',
        quarantineReason: 'context_epoch_changed',
      });
      const target = persistence.startTurn(task.id, 'stale completion is excluded');
      expect(
        persistence
          .prepareContext(task.id, target.turnId)
          .fragments.some((fragment) => fragment.id === 'completion-manual'),
      ).toBe(false);
      persistence.close();
    });

    it('persists immutable intelligence step snapshots in turn order', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'step snapshot');
      const first = persistence.createIntelligenceStep({
        taskId: task.id,
        turnId: turn.turnId,
        model: 'mock-v1',
        effort: 'low',
        contextDigest: 'a'.repeat(64),
        toolCatalogDigest: 'b'.repeat(64),
        policyEpoch: 0,
        workspaceRevision: 'workspace-v1',
        contractRevision: null,
      });
      persistence.transitionIntelligenceStep(first.stepId, 'sampling');
      persistence.transitionIntelligenceStep(first.stepId, 'sampled');
      persistence.transitionIntelligenceStep(first.stepId, 'completed');
      const second = persistence.createIntelligenceStep({
        taskId: task.id,
        turnId: turn.turnId,
        model: 'mock-v1',
        effort: 'low',
        contextDigest: 'c'.repeat(64),
        toolCatalogDigest: 'b'.repeat(64),
        policyEpoch: 1,
        workspaceRevision: 'workspace-v2',
        contractRevision: 2,
      });

      expect(persistence.listIntelligenceSteps(turn.turnId)).toEqual([
        first,
        { ...second, ordinal: 2 },
      ]);
      persistence.close();

      const db = new Database(path, { readonly: true });
      expect(
        db.prepare('SELECT ordinal, state FROM intelligence_steps ORDER BY ordinal').all(),
      ).toEqual([
        { ordinal: 1, state: 'completed' },
        { ordinal: 2, state: 'prepared' },
      ]);
      db.close();
    });

    it('migrates legacy command state constraints without losing command output', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = startExecutingTurn(persistence, task.id);
      const spec = createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'c'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      });
      persistence.prepareCommand({
        id: 'legacy-command',
        taskId: task.id,
        turnId: turn.turnId,
        callId: 'legacy-call',
        spec,
        purpose: 'Verify fixture',
        risk: 'high',
        createdAt: new Date().toISOString(),
      });
      persistence.close();
      const legacy = new Database(path);
      legacy.pragma('foreign_keys = OFF');
      const schema = (
        legacy.prepare("SELECT sql FROM sqlite_master WHERE name = 'command_runs'").get() as {
          sql: string;
        }
      ).sql;
      legacy.exec(`
        ${schema.replace(/CREATE TABLE "?command_runs"?/, 'CREATE TABLE legacy_commands').replace("'starting',", '')};
        INSERT INTO legacy_commands SELECT * FROM command_runs;
        DROP TABLE command_runs;
        ALTER TABLE legacy_commands RENAME TO command_runs;
        CREATE INDEX command_runs_task_created_idx ON command_runs(task_id, created_at, id);
        -- A database from before v82 has none of the later command columns either.
        DELETE FROM schema_migrations WHERE version IN (82, 107);
      `);
      legacy
        .prepare(
          `INSERT INTO command_output_chunks VALUES (?, 1, 'stdout', 'legacy-output', 13, ?, ?)`,
        )
        .run(
          'legacy-command',
          createHash('sha256').update('legacy-output').digest('hex'),
          new Date().toISOString(),
        );
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getCommand('legacy-command').purpose).toBe('Verify fixture');
      expect(migrated.getCommand('legacy-command').state).toBe('interrupted');
      const resumedTask = migrated.createTask();
      const resumedTurn = startExecutingTurn(migrated, resumedTask.id);
      migrated.prepareCommand({
        id: 'new-command',
        taskId: resumedTask.id,
        turnId: resumedTurn.turnId,
        callId: 'new-call',
        spec,
        purpose: 'Verify migration',
        risk: 'high',
        createdAt: new Date().toISOString(),
      });
      expect(migrated.beginCommand('new-command').state).toBe('starting');
      migrated.close();
      const verified = new Database(path, { readonly: true });
      expect(verified.prepare('SELECT text FROM command_output_chunks').all()).toEqual([
        { text: 'legacy-output' },
      ]);
      expect(verified.pragma('foreign_key_check')).toEqual([]);
      verified.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getCommand('legacy-command').state).toBe('interrupted');
      expect(reopened.getCommand('new-command').state).toBe('interrupted');
      reopened.close();
    });

    it.each(['normal', 'answer', 'summary'])('matches Goal display on reopen (%s)', (mode) => {
      const { persistence, path } = createPersistence();
      const { id: taskId } = persistence.createTask();
      const { turnId } =
        mode === 'normal'
          ? persistence.startTurn(taskId, 'test')
          : persistence.startGoalTurn(taskId, 'test').started;
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        persistence.changeStage(taskId, turnId, stage);
      const messageId = randomUUID();
      const report =
        '```sprint-goal\n' +
        JSON.stringify({ turnId, status: 'achieved', summary: '要約' }) +
        '\n```';
      persistence.appendDelta(taskId, turnId, messageId, '説明\n\n');
      const id = randomUUID(),
        at = '2026-07-23T00:00:01.000Z';
      persistence.prepareCommand({
        id,
        taskId,
        turnId,
        callId: id,
        risk: 'low',
        purpose: 'test',
        createdAt: at,
        spec: createExecutionSpec({
          absoluteExecutable: process.execPath,
          executionIdentityDigest: 'c'.repeat(64),
          argv: ['--version'],
          cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
          envDelta: {},
          stdinMode: 'closed',
          shell: 'none',
        }),
      });
      persistence.completeCommand({
        commandId: id,
        state: 'canceled',
        exitCode: null,
        signal: null,
        outputBytes: 0,
        truncated: false,
        finishedAt: at,
      });
      persistence.changeStage(taskId, turnId, 'synthesizing');
      const final = mode === 'summary' ? report : '回答\n' + report;
      expect(mainConclusion).toBe(sharedConclusion);
      expect(mainConclusion(final, turnId)?.text).toBe(mode === 'summary' ? '要約' : '回答');
      expect(mainConclusion(final, 'other')).toBeNull();
      persistence.appendDelta(taskId, turnId, messageId, final);
      persistence.completeTurnAndFinishGoal(taskId, turnId, 'completed', final);
      const orders = persistence.snapshot(taskId).displayOrders;
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.snapshot(taskId).displayOrders).toEqual(orders);
        expect(orders?.[0]?.conclusion).toEqual(
          mode === 'normal'
            ? undefined
            : { retained: mode === 'summary' ? 2 : 6, summary: mode === 'summary' },
        );
      } finally {
        reopened.close();
      }
    });

    it.each(['mismatch', 'legacy', 'malformed'] as const)(
      'keeps terminal evidence distinct from discarded display events (%s)',
      (mode) => {
        const { persistence } = createPersistence();
        const { id: taskId } = persistence.createTask();
        const earlier = startExecutingTurn(persistence, taskId).turnId;
        const first = randomUUID();
        persistence.appendDelta(taskId, earlier, first, 'earlier');
        persistence.changeStage(taskId, earlier, 'synthesizing');
        persistence.completeTurn(taskId, earlier, 'completed');
        const { turnId } = persistence.startGoalTurn(taskId, 'test').started;
        for (const stage of ['understanding', 'planning', 'executing'] as const)
          persistence.changeStage(taskId, turnId, stage);
        const messageId = randomUUID(),
          id = randomUUID(),
          at = '2026-07-23T00:00:01.000Z';
        const summary = 'team/__private__ に Issue を起票して\n\nタイトル: 配色\n\n本文: 確認';
        const report =
          '```sprint-goal\n' + JSON.stringify({ turnId, status: 'achieved', summary }) + '\n```';
        persistence.appendDelta(taskId, turnId, messageId, '説明\n\n');
        persistence.prepareCommand({
          id,
          taskId,
          turnId,
          callId: id,
          risk: 'low',
          purpose: 'test',
          createdAt: at,
          spec: createExecutionSpec({
            absoluteExecutable: process.execPath,
            executionIdentityDigest: 'c'.repeat(64),
            argv: ['--version'],
            cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
            envDelta: {},
            stdinMode: 'closed',
            shell: 'none',
          }),
        });
        persistence.completeCommand({
          commandId: id,
          state: 'canceled',
          exitCode: null,
          signal: null,
          outputBytes: 0,
          truncated: false,
          finishedAt: at,
        });
        persistence.changeStage(taskId, turnId, 'synthesizing');
        persistence.appendDelta(taskId, turnId, messageId, report);
        persistence.completeTurnAndFinishGoal(taskId, turnId, 'completed', report);
        const before = persistence.snapshot(taskId);
        expect(before.displayOrders?.[0]?.conclusion).toMatchObject({ summary: true });
        expect(before.terminalTurns).toHaveLength(2);
        const messages = persistence.listMessages(taskId);
        expect(messages.find((m) => m.id === messageId)?.content).toBe(summary);
        // Shadow only this new fixture's reads. Never rewrite a saved event.
        const connection = persistence['db'];
        const value =
          mode === 'malformed'
            ? "'{}'"
            : "json_set(payload_json,'$.turnId','00000000-0000-4000-8000-000000000000')";
        const filter =
          mode === 'legacy'
            ? "WHERE type NOT IN ('message.delta','command.started','command.completed')"
            : '';
        connection.exec(`CREATE TEMP VIEW turn_events AS SELECT id, task_id, turn_id, seq, schema_version, type,
          CASE WHEN type='message.delta' AND json_extract(payload_json,'$.messageId')='${messageId}' THEN ${value}
          ELSE payload_json END AS payload_json, created_at FROM main.turn_events ${filter}`);
        try {
          const snapshot = persistence.snapshot(taskId);
          expect(snapshot.displayOrders).toBeUndefined();
          expect(snapshot.knownTurnIds).toEqual(before.knownTurnIds);
          expect(persistence.listMessages(taskId)).toEqual(messages);
          expect(snapshot.terminalTurns).toEqual(
            mode === 'legacy'
              ? before.terminalTurns
              : [{ turnId: earlier, state: 'completed', assistantMessageId: first }],
          );
        } finally {
          connection.exec('DROP VIEW temp.turn_events');
          persistence.close();
        }
      },
    );

    it('restores only successful answer owners even when partial messages look identical', () => {
      const { persistence, path } = createPersistence();
      const { id: taskId } = persistence.createTask();
      const expected = [];
      for (const state of ['completed', 'canceled', 'failed', 'failed', 'interrupted'] as const) {
        const { turnId } = startExecutingTurn(persistence, taskId);
        const assistantMessageId = randomUUID();
        persistence.appendDelta(taskId, turnId, assistantMessageId, 'identical answer');
        persistence.changeStage(taskId, turnId, 'synthesizing');
        if (state === 'canceled') persistence.cancelTurn(taskId, turnId);
        else persistence.completeTurn(taskId, turnId, state);
        if (state === 'completed') expected.push({ turnId, state, assistantMessageId });
      }
      const other = persistence.createTask();
      expect(persistence.snapshot(other.id).terminalTurns).toEqual([]);
      expect(persistence.snapshot(taskId).terminalTurns).toEqual(expected);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        const snapshot = reopened.snapshot(taskId);
        expect(snapshot.terminalTurns).toEqual(expected);
        expect(snapshot.canceledTurnIds).toEqual([]);
        expect(snapshot.turnFailures ?? []).toEqual([]);
        expect(
          reopened
            .listMessages(taskId)
            .filter((m) => m.author === 'assistant' && m.content === 'identical answer'),
        ).toHaveLength(5);
      } finally {
        reopened.close();
      }
    });

    it('restores history outcomes without inferring from messages or approval withdrawal', () => {
      const { persistence, path } = createPersistence();
      const { taskId, canceled, failed, interrupted } = (() => {
        try {
          const { id: taskId } = persistence.createTask();
          const canceled = startExecutingTurn(persistence, taskId).turnId;
          persistence.cancelTurnAndFinishGoal(taskId, canceled, 'part');
          const failed = startExecutingTurn(persistence, taskId).turnId;
          persistence.completeTurn(taskId, failed, 'failed');
          const completed = startExecutingTurn(persistence, taskId).turnId;
          persistence.changeStage(taskId, completed, 'synthesizing');
          persistence.completeTurn(taskId, completed, 'completed', 'partial **');
          const interrupted = startExecutingTurn(persistence, taskId).turnId;
          expect(persistence.interruptActiveTurns()).toBe(1);
          const { id: otherTask } = persistence.createTask();
          const other = startExecutingTurn(persistence, otherTask).turnId;
          persistence.cancelTurnAndFinishGoal(otherTask, other, 'another task');
          return { taskId, canceled, failed, interrupted };
        } finally {
          persistence.close();
        }
      })();
      const reopened = new SqlitePersistenceClient(path);
      try {
        const snapshot = reopened.snapshot(taskId);
        expect(snapshot.turnOutcomes).toHaveLength(3);
        expect(snapshot.turnOutcomes).toEqual(
          expect.arrayContaining([
            { turnId: canceled, state: 'canceled' },
            { turnId: failed, state: 'failed' },
            { turnId: interrupted, state: 'interrupted' },
          ]),
        );
        expect(snapshot.canceledTurnIds).toEqual([]);
        expect(snapshot.turnFailures).toEqual([]);
      } finally {
        reopened.close();
      }
    });

    it.each([true, false])('restores cancellation order with a notice (body: %s)', (body) => {
      const { persistence, path } = createPersistence();
      const { id: taskId } = persistence.createTask();
      const { turnId } = startExecutingTurn(persistence, taskId);
      const id = randomUUID();
      const at = '2026-07-23T00:00:01.000Z';
      if (body) persistence.appendDelta(taskId, turnId, randomUUID(), '通知');
      persistence.prepareCommand({
        id,
        taskId,
        turnId,
        callId: id,
        risk: 'low',
        purpose: 'test',
        createdAt: at,
        spec: createExecutionSpec({
          absoluteExecutable: process.execPath,
          executionIdentityDigest: 'c'.repeat(64),
          argv: ['--version'],
          cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
          envDelta: {},
          stdinMode: 'closed',
          shell: 'none',
        }),
      });
      persistence.beginCommand(id);
      persistence.startCommand({ commandId: id, pid: 123, processStartTime: id, startedAt: at });
      persistence.completeCommand({
        commandId: id,
        state: 'exited',
        exitCode: 0,
        signal: null,
        outputBytes: 0,
        truncated: false,
        finishedAt: at,
      });
      const { event } = persistence.cancelTurnAndFinishGoal(taskId, turnId, '通知');
      const reply = persistence.listMessages(taskId).at(-1)!;
      expect(reply.content).toBe(body ? '通知\n\n通知' : '通知');
      const before = persistence.snapshot(taskId);
      expect(before.terminalTurns).toEqual([]);
      expect(before.displayOrders?.[0]?.conclusion).toEqual({
        kind: 'cancel',
        contentSha256: createHash('sha256').update(reply.content, 'utf16le').digest('hex'),
        messageId: reply.id,
        seq: event!.seq,
      });
      expect(persistence.cancelTurnAndFinishGoal(taskId, turnId, '別通知').event).toBeNull();
      expect(() => persistence.appendDelta(taskId, turnId, reply.id, '別本文')).toThrow(
        /Turn is not streaming/,
      );
      expect(persistence.snapshot(taskId).displayOrders).toEqual(before.displayOrders);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.snapshot(taskId).displayOrders).toEqual(before.displayOrders);
        const db = reopened['db'];
        for (const missing of ['turn.completed', 'turn.accepted', 'command.completed']) {
          db.exec(
            "CREATE TEMP VIEW turn_events AS SELECT * FROM main.turn_events WHERE type <> '" +
              missing +
              "'",
          );
          try {
            expect(reopened.snapshot(taskId).displayOrders?.[0]?.conclusion).toBeUndefined();
          } finally {
            db.exec('DROP VIEW temp.turn_events');
          }
        }
      } finally {
        reopened.close();
      }
    });

    it.each([true, false])('restores cancellation order (started: %s)', (started) => {
      const { persistence, path } = createPersistence();
      const { id: taskId } = persistence.createTask();
      const { turnId } = startExecutingTurn(persistence, taskId);
      const spec = createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'c'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      });
      const messageId = randomUUID();
      const at = '2026-07-23T00:00:01.000Z';
      const first = persistence.appendDelta(taskId, turnId, messageId, '😀');
      persistence.appendDelta(taskId, turnId, messageId, '確認');
      expect(persistence.snapshot(taskId).knownTurnIds).toEqual([turnId]);
      expect(persistence.snapshot(taskId).displayOrders?.[0]?.parts).toEqual([
        { kind: 'text', messageId, seq: first.seq, length: 4 },
      ]);
      const record = (id: string, state: 'exited' | 'canceled') => {
        persistence.prepareCommand({
          id,
          taskId,
          turnId,
          callId: id,
          spec,
          purpose: '試験',
          risk: 'low',
          createdAt: at,
        });
        if (id === 'a' && !started) {
          const { event, command } = persistence.completeCommand({
            commandId: id,
            state: 'canceled',
            exitCode: null,
            signal: null,
            outputBytes: 0,
            truncated: false,
            finishedAt: at,
          });
          expect(command).toMatchObject({ startedAt: null, pid: null, state: 'canceled' });
          return event.seq;
        }
        persistence.beginCommand(id);
        const { event } = persistence.startCommand({
          commandId: id,
          pid: 123,
          processStartTime: id,
          startedAt: at,
        });
        persistence.appendCommandOutput({
          commandId: id,
          seq: 1,
          stream: 'stdout',
          text: 'ok',
          byteLength: 2,
          createdAt: at,
        });
        persistence.completeCommand({
          commandId: id,
          state,
          exitCode: state === 'exited' ? 0 : null,
          signal: null,
          outputBytes: 2,
          truncated: false,
          finishedAt: at,
        });
        return event.seq;
      };
      const one = record('z', 'exited');
      const middle = persistence.appendDelta(taskId, turnId, messageId, '\n\n次');
      const two = record('a', 'canceled');
      persistence.changeStage(taskId, turnId, 'synthesizing');
      const end = persistence.appendDelta(taskId, turnId, messageId, '\n\n次');
      persistence.completeTurn(taskId, turnId, 'completed', '次');
      const expected = [
        {
          taskId,
          turnId,
          throughSeq: end.seq,
          parts: [
            { kind: 'text', seq: first.seq, messageId, length: 4 },
            { kind: 'command', seq: one, commandId: 'z' },
            { kind: 'text', seq: middle.seq, messageId, length: 3 },
            { kind: 'command', seq: two, commandId: 'a' },
            { kind: 'text', seq: end.seq, messageId, length: 3 },
          ],
        },
      ];
      const history = persistence.listEventsAfter(taskId, 0);
      expect(history.filter((e) => e.type === 'command.started').length).toBe(started ? 2 : 1);
      expect(history.filter((e) => e.type === 'command.completed').length).toBe(2);
      const orders = persistence.snapshot(taskId).displayOrders;
      persistence.close();
      expect(orders).toEqual(expected);
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.listEventsAfter(taskId, 0)).toEqual(history);
        expect(reopened.snapshot(taskId).knownTurnIds).toEqual([turnId]);
        expect(reopened.snapshot(taskId).terminalTurns).toEqual([
          { turnId, state: 'completed', assistantMessageId: messageId },
        ]);
        expect(reopened.snapshot(taskId).displayOrders).toEqual(expected);
        expect(reopened.listMessages(taskId).at(-1)).toMatchObject({
          content: '次',
          workContent: '😀確認\n\n次',
        });
        expect(reopened.listCommands(taskId).map((c) => c.state)).toEqual(['exited', 'canceled']);
      } finally {
        reopened.close();
      }
    });

    it('persists command lifecycle and replays sanitized mixed-stream output in global order', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const started = startExecutingTurn(persistence, task.id);
      const spec = createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'c'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'a'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      });
      const commandInput = {
        id: 'command-1',
        taskId: task.id,
        turnId: started.turnId,
        callId: 'call-1',
        spec,
        purpose: '変更の整合性を確認します',
        risk: 'high' as const,
        createdAt: '2026-07-23T00:00:00.000Z',
      };
      const prepared = persistence.prepareCommand(commandInput);
      expect(prepared.state).toBe('prepared');
      expect(prepared).toMatchObject({
        purpose: '変更の整合性を確認します',
        risk: 'high',
      });
      expect(persistence.beginCommand(prepared.id).state).toBe('starting');
      expect(
        persistence.startCommand({
          commandId: prepared.id,
          pid: 123,
          processStartTime: 'lease-start-1',
          startedAt: '2026-07-23T00:00:01.000Z',
        }).event.type,
      ).toBe('command.started');
      const observed = [
        { seq: 1, stream: 'stdout' as const, text: 'one\n' },
        { seq: 2, stream: 'stderr' as const, text: 'two\n' },
        { seq: 3, stream: 'stdout' as const, text: 'three\n' },
      ];
      for (const chunk of observed)
        persistence.appendCommandOutput({
          commandId: prepared.id,
          ...chunk,
          byteLength: Buffer.byteLength(chunk.text),
          createdAt: '2026-07-23T00:00:02.000Z',
        });
      const completed = persistence.completeCommand({
        commandId: prepared.id,
        state: 'exited',
        exitCode: 0,
        signal: null,
        outputBytes: observed.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text), 0),
        truncated: false,
        finishedAt: '2026-07-23T00:00:03.000Z',
      });
      expect(completed.event.type).toBe('command.completed');
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listCommands(task.id)).toMatchObject([
        {
          id: prepared.id,
          purpose: '変更の整合性を確認します',
          risk: 'high',
          state: 'exited',
        },
      ]);
      expect(reopened.listCommandOutput(prepared.id)).toEqual(
        observed.map((chunk) => ({ ...chunk, byteLength: Buffer.byteLength(chunk.text) })),
      );
      expect(
        reopened
          .listEventsAfter(task.id, 0)
          .filter(({ type }) => type.startsWith('command.'))
          .map(({ type }) => type),
      ).toEqual([
        'command.started',
        'command.output',
        'command.output',
        'command.output',
        'command.completed',
      ]);
      reopened.close();

      const tamper = new Database(path);
      tamper
        .prepare(
          'UPDATE command_output_chunks SET content_hash = ? WHERE command_id = ? AND seq = 1',
        )
        .run('0'.repeat(64), prepared.id);
      tamper.close();
      const compromised = new SqlitePersistenceClient(path);
      expect(() => compromised.listCommandOutput(prepared.id)).toThrow(
        'Command output integrity check failed',
      );
      compromised.close();
    });

    it('reads the last durable managed tool ordinal after reopening a Turn', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const started = startExecutingTurn(persistence, task.id);
      expect(persistence.readManagedToolLastOrdinal(task.id, started.turnId)).toBe(0);
      for (const ordinal of [1, 2])
        persistence.recordManagedToolLifecycle({
          taskId: task.id,
          turnId: started.turnId,
          callId: `managed-call-${ordinal}`,
          ordinal,
          providerName: 'read_file',
          catalogDigest: 'd'.repeat(64),
          state: 'requested',
          occurredAt: new Date(Date.UTC(2026, 7, 18, 0, 0, ordinal)).toISOString(),
        });
      expect(() =>
        persistence.recordManagedToolLifecycle({
          taskId: task.id,
          turnId: started.turnId,
          callId: 'next-step-with-reset-ordinal',
          ordinal: 1,
          providerName: 'read_file',
          catalogDigest: 'd'.repeat(64),
          state: 'requested',
          occurredAt: '2026-08-18T00:01:00.000Z',
        }),
      ).toThrow('UNIQUE constraint failed: managed_tool_calls.turn_id, managed_tool_calls.ordinal');
      expect(persistence.readManagedToolLastOrdinal(task.id, started.turnId)).toBe(2);
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.readManagedToolLastOrdinal(task.id, started.turnId)).toBe(2);
      reopened.close();
    });

    it('persists the canonical managed tool lifecycle and rejects invalid transitions', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const started = startExecutingTurn(persistence, task.id);
      const base = {
        taskId: task.id,
        turnId: started.turnId,
        callId: 'managed-call-1',
        ordinal: 1,
        providerName: 'read_file',
        catalogDigest: 'd'.repeat(64),
      } as const;
      for (const [index, state] of [
        'requested',
        'prepared',
        'awaiting_approval',
        'queued',
        'running',
        'succeeded',
      ].entries())
        persistence.recordManagedToolLifecycle({
          ...base,
          state: state as never,
          occurredAt: new Date(Date.UTC(2026, 7, 18, 0, 0, index)).toISOString(),
        });
      expect(() =>
        persistence.recordManagedToolLifecycle({
          ...base,
          state: 'running',
          occurredAt: '2026-08-18T00:01:00.000Z',
        }),
      ).toThrow('Invalid managed tool lifecycle transition');
      persistence.close();

      const db = new Database(path, { readonly: true });
      expect(db.prepare('SELECT state, finished_at FROM managed_tool_calls').get()).toMatchObject({
        state: 'succeeded',
        finished_at: '2026-08-18T00:00:05.000Z',
      });
      expect(db.prepare('SELECT state FROM managed_tool_call_events ORDER BY seq').all()).toEqual([
        { state: 'requested' },
        { state: 'prepared' },
        { state: 'awaiting_approval' },
        { state: 'queued' },
        { state: 'running' },
        { state: 'succeeded' },
      ]);
      db.close();
    });

    it('persists one revisioned managed plan per Turn', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const turn = persistence.startTurn(task.id, 'managed plan');
      expect(
        persistence.recordManagedTurnPlan({
          taskId: task.id,
          turnId: turn.turnId,
          items: [
            { step: 'inspect', status: 'completed' },
            { step: 'implement', status: 'in_progress' },
          ],
          updatedAt: '2026-08-18T00:00:00.000Z',
        }),
      ).toEqual({ revision: 1 });
      expect(
        persistence.recordManagedTurnPlan({
          taskId: task.id,
          turnId: turn.turnId,
          items: [{ step: 'verify', status: 'in_progress' }],
          updatedAt: '2026-08-18T00:01:00.000Z',
        }),
      ).toEqual({ revision: 2 });
      persistence.close();
      const db = new Database(path, { readonly: true });
      expect(db.prepare('SELECT revision, items_json FROM managed_turn_plans').get()).toEqual({
        revision: 2,
        items_json: JSON.stringify([{ step: 'verify', status: 'in_progress' }]),
      });
      db.close();
    });

    it('marks a running command interrupted on restart and never reconnects by PID', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const started = startExecutingTurn(persistence, task.id);
      const spec = createExecutionSpec({
        absoluteExecutable: process.execPath,
        executionIdentityDigest: 'd'.repeat(64),
        argv: ['--version'],
        cwdIdentity: { canonicalPath: process.cwd(), identityDigest: 'b'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      });
      persistence.prepareCommand({
        id: 'command-interrupted',
        taskId: task.id,
        turnId: started.turnId,
        callId: 'call-interrupted',
        spec,
        purpose: '再起動テスト',
        risk: 'high',
        createdAt: '2026-07-23T00:00:00.000Z',
      });
      persistence.beginCommand('command-interrupted');
      const running = persistence.startCommand({
        commandId: 'command-interrupted',
        pid: 999_999,
        processStartTime: 'old-process',
        startedAt: '2026-07-23T00:00:01.000Z',
      });
      const messageId = randomUUID();
      const before = persistence.appendDelta(task.id, started.turnId, messageId, 'A');
      persistence.prepareCommand({
        id: 'command-never-dispatched',
        taskId: task.id,
        turnId: started.turnId,
        callId: 'call-never-dispatched',
        spec,
        purpose: '未開始コマンドテスト',
        risk: 'high',
        createdAt: '2026-07-23T00:00:02.000Z',
      });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getCommand('command-interrupted').state).toBe('interrupted');
      expect(reopened.getCommand('command-never-dispatched').state).toBe('interrupted');
      const terminals = reopened
        .listEventsAfter(task.id, 0)
        .filter((event) => event.type === 'command.completed');
      const orders = reopened.snapshot(task.id).displayOrders;
      reopened.close();
      expect(terminals).toHaveLength(2);
      const unstarted = terminals.find((e) => e.command.id === 'command-never-dispatched')!;
      expect(unstarted.command).toMatchObject({ state: 'interrupted', pid: null, startedAt: null });
      expect(orders?.[0]?.parts).toEqual([
        { kind: 'command', commandId: 'command-interrupted', seq: running.event.seq },
        { kind: 'text', messageId, seq: before.seq, length: 1 },
        { kind: 'command', commandId: 'command-never-dispatched', seq: unstarted.seq },
      ]);
      const again = new SqlitePersistenceClient(path);
      try {
        expect(again.snapshot(task.id).displayOrders).toEqual(orders);
      } finally {
        again.close();
      }
    });

    commandExecutionIt(
      'seals the exact command before authorization and commits output before publishing it',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const workspacePath = join(path, '..');
        persistence.setWorkspace(task.id, workspacePath);
        const started = startExecutingTurn(persistence, task.id);
        const published: string[] = [];
        let authorizedInput: unknown;
        const broker = createDefaultToolBroker(
          () => persistence.getPermissionPolicy(task.id).policyEpoch,
          (request) => {
            authorizedInput = request.input;
            return { decision: 'allow', reason: 'integration_test' };
          },
          {
            persistence,
            publish: (event) => {
              if (event.type === 'command.output') {
                const replay = persistence.listCommandOutput(event.commandId);
                expect(replay.at(-1)?.seq).toBe(event.outputSeq);
              }
              published.push(event.type);
            },
          },
        );
        startMockTurnCatalog(broker, {
          taskId: task.id,
          turnId: started.turnId,
          workspaceId: 'workspace-1',
          policyEpoch: 0,
        });
        const { executable, argv } = commandOutputFixture();
        let result: { exitCode: number; outputBytes: number };
        try {
          result = (await broker.dispatch({
            taskId: task.id,
            turnId: started.turnId,
            callId: 'command-call-1',
            providerName: 'run_command',
            input: {
              executable,
              argv,
              cwd: '.',
              purpose: '変更の整合性を確認します',
            },
          })) as { exitCode: number; outputBytes: number };
        } catch (error) {
          persistence.close();
          throw error;
        }

        expect(result.exitCode).toBe(0);
        expect(authorizedInput).toMatchObject({
          absoluteExecutable: executable,
          argv,
          cwdIdentity: { canonicalPath: expect.any(String), identityDigest: expect.any(String) },
          shell: 'none',
        });
        expect(published[0]).toBe('command.started');
        expect(published.at(-1)).toBe('command.completed');
        const commandEvent = persistence
          .listEventsAfter(task.id, 0)
          .find((event) => event.type === 'command.completed');
        expect(commandEvent).toMatchObject({
          type: 'command.completed',
          command: { state: 'exited' },
        });
        persistence.close();
      },
    );

    commandExecutionIt(
      'refuses a command whose argv repeats the executable without asking for approval',
      async () => {
        const { executable, argv } = commandOutputFixture();
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.setWorkspace(task.id, join(path, '..'));
        const started = startExecutingTurn(persistence, task.id);
        let authorizations = 0;
        const broker = createDefaultToolBroker(
          () => persistence.getPermissionPolicy(task.id).policyEpoch,
          () => {
            authorizations += 1;
            return { decision: 'allow', reason: 'integration_test' };
          },
          { persistence, publish: () => undefined },
        );
        startMockTurnCatalog(broker, {
          taskId: task.id,
          turnId: started.turnId,
          workspaceId: 'workspace-1',
          policyEpoch: 0,
        });

        try {
          // Providers repeat the executable even though the tool contract forbids it (#467).
          await expect(
            broker.dispatch({
              taskId: task.id,
              turnId: started.turnId,
              callId: 'command-repeated-executable',
              providerName: 'run_command',
              input: {
                executable,
                argv: [basename(executable), ...argv],
                cwd: '.',
                purpose: '実行ファイル名の重複を確認します',
              },
            }),
          ).rejects.toMatchObject({
            name: 'CommandRunnerError',
            code: 'ARGV_REPEATS_EXECUTABLE',
          });
          // Nothing was sealed, so no approval was requested and no command row exists to run,
          // cancel, or replay.
          expect(authorizations).toBe(0);
          expect(persistence.listCommands(task.id)).toEqual([]);
          expect(persistence.listEventsAfter(task.id, 0).map(({ type }) => type)).not.toContain(
            'command.started',
          );

          // The Turn stays usable: the provider resends the same work with a correct argv.
          const result = (await broker.dispatch({
            taskId: task.id,
            turnId: started.turnId,
            callId: 'command-resent-executable',
            providerName: 'run_command',
            input: {
              executable,
              argv,
              cwd: '.',
              purpose: '実行ファイル名の重複を確認します',
            },
          })) as { exitCode: number };
          expect(result.exitCode).toBe(0);
          expect(persistence.listCommands(task.id)).toEqual([
            expect.objectContaining({
              callId: 'command-resent-executable',
              executable,
              argv,
              state: 'exited',
            }),
          ]);
        } finally {
          persistence.close();
        }
      },
    );

    commandExecutionIt(
      'resolves command cwd from the sealed Turn roots after Workspace changes',
      async () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        const primaryAtStart = join(dirname(path), 'root-at-start');
        const primaryAfterChange = join(dirname(path), 'root-after-change');
        mkdirSync(primaryAtStart);
        mkdirSync(primaryAfterChange);
        persistence.setWorkspace(task.id, primaryAtStart);
        const started = startExecutingTurn(persistence, task.id);
        persistence.setWorkspace(task.id, primaryAfterChange);
        let authorizedInput: unknown;
        const broker = createDefaultToolBroker(
          () => 0,
          (request) => {
            authorizedInput = request.input;
            return { decision: 'deny', reason: 'snapshot_test' };
          },
          { persistence, publish: () => undefined },
        );
        startMockTurnCatalog(broker, {
          taskId: task.id,
          turnId: started.turnId,
          workspaceId: 'workspace-1',
          policyEpoch: 0,
        });

        await expect(
          broker.dispatch({
            taskId: task.id,
            turnId: started.turnId,
            callId: 'sealed-root-command',
            providerName: 'run_command',
            input: {
              executable: commandOutputFixture().executable,
              argv: ['unused'],
              cwd: '.',
              purpose: 'Turn snapshot test',
            },
          }),
        ).rejects.toMatchObject({ name: 'ToolAuthorizationDeniedError' });
        expect(authorizedInput).toMatchObject({
          cwdIdentity: { canonicalPath: realpathSync(primaryAtStart) },
        });
        persistence.close();
      },
    );

    windowsCommandGateIt('runs the command tool inside an owned Windows Job Object', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      const workspacePath = join(path, '..');
      persistence.setWorkspace(task.id, workspacePath);
      const started = startExecutingTurn(persistence, task.id);
      const published: string[] = [];
      const broker = createDefaultToolBroker(
        () => persistence.getPermissionPolicy(task.id).policyEpoch,
        () => ({ decision: 'allow', reason: 'integration_test' }),
        {
          persistence,
          publish: (event) => published.push(event.type),
        },
      );
      startMockTurnCatalog(broker, {
        taskId: task.id,
        turnId: started.turnId,
        workspaceId: 'workspace-1',
        policyEpoch: 0,
      });

      const result = (await broker.dispatch({
        taskId: task.id,
        turnId: started.turnId,
        callId: 'command-windows-gate',
        providerName: 'run_command',
        input: {
          executable: 'C:\\Windows\\System32\\where.exe',
          argv: ['cmd.exe'],
          cwd: '.',
          purpose: 'Windows gate test',
        },
      })) as { exitCode: number; outputBytes: number };
      expect(result).toMatchObject({ exitCode: 0 });
      expect(persistence.listCommands(task.id)).toEqual([
        expect.objectContaining({
          callId: 'command-windows-gate',
          state: 'exited',
          pid: expect.any(Number),
        }),
      ]);
      expect(published).toEqual(['command.started', 'command.output', 'command.completed']);
      persistence.close();
    });

    it('terminalizes a prepared command when authorization is denied without failing the Turn', async () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask();
      persistence.setWorkspace(task.id, join(path, '..'));
      const started = startExecutingTurn(persistence, task.id);
      const broker = createDefaultToolBroker(
        () => 0,
        () => ({ decision: 'deny', reason: 'integration_deny' }),
        { persistence, publish: () => undefined },
      );
      startMockTurnCatalog(broker, {
        taskId: task.id,
        turnId: started.turnId,
        workspaceId: 'workspace-1',
        policyEpoch: 0,
      });

      await expect(
        broker.dispatch({
          taskId: task.id,
          turnId: started.turnId,
          callId: 'command-denied',
          providerName: 'run_command',
          input: {
            executable:
              process.platform === 'win32'
                ? 'C:\\Windows\\System32\\where.exe'
                : commandOutputFixture().executable,
            argv: ['denied'],
            cwd: '.',
            purpose: '拒否時の挙動を確認します',
          },
        }),
      ).rejects.toMatchObject({ name: 'ToolAuthorizationDeniedError' });
      const completed = persistence
        .listEventsAfter(task.id, 0)
        .find(
          (event) =>
            event.type === 'command.completed' && event.command.callId === 'command-denied',
        );
      expect(completed).toMatchObject({
        type: 'command.completed',
        command: { state: 'canceled', pid: null },
      });
      expect(persistence.getActiveTurnId(task.id)).toBe(started.turnId);
      persistence.close();
    });

    it('bridges the known legacy v35-v38 lineage and keeps the bridge idempotent', () => {
      const { persistence, path } = createPersistence();
      persistence.close();

      const legacy = new Database(path);
      legacy
        .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?')
        .run('real-runtimes-only-v35-migrate-legacy-runtime-records', 35);
      legacy
        .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?')
        .run('project-context-hub-a1-v36-projects-and-task-membership', 36);
      legacy
        .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?')
        .run('project-context-hub-v37-references-memories-manifests', 37);
      legacy
        .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = ?')
        .run('project-context-hub-v38-reference-content-digest', 38);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      const compatibility = new Database(path, { readonly: true });
      expect(
        compatibility.prepare('SELECT lineage FROM schema_migration_compatibility').get(),
      ).toEqual({ lineage: 'legacy-team-project-lineage-v1' });
      expect(
        compatibility
          .prepare('SELECT checksum FROM schema_migrations WHERE version IN (55, 56, 57, 58)')
          .all(),
      ).toEqual([
        { checksum: 'project-context-hub-v55-project-core' },
        { checksum: 'project-context-hub-v56-context-seals' },
        { checksum: 'project-context-hub-v57-reference-files' },
        { checksum: 'project-context-hub-v58-explicit-memory' },
      ]);
      compatibility.close();
      migrated.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.close();
    });

    it('bridges the known runtime-diagnostics v66 collision and keeps the bridge idempotent', () => {
      const { persistence, path } = createPersistence();
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
        DROP TABLE image_attachments;
        DROP INDEX messages_id_task_unique;
        ALTER TABLE provider_connections DROP COLUMN automatic_model_release;
        DELETE FROM schema_migrations WHERE version IN (67, 68, 69);
        UPDATE schema_migrations SET checksum = 'runtime-failure-diagnostics-v66'
          WHERE version = 66;
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      const inspection = new Database(path, { readonly: true });
      expect(inspection.prepare("PRAGMA table_info('provider_connections')").all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'automatic_model_release' })]),
      );
      expect(
        inspection
          .prepare('SELECT version, checksum FROM schema_migrations WHERE version IN (66, 69)')
          .all(),
      ).toEqual([
        { version: 66, checksum: 'runtime-failure-diagnostics-v66' },
        { version: 69, checksum: 'runtime-failure-diagnostics-v69' },
      ]);
      expect(
        inspection
          .prepare('SELECT lineage FROM schema_migration_compatibility WHERE lineage = ?')
          .get('legacy-runtime-diagnostics-v66-collision-v1'),
      ).toEqual({ lineage: 'legacy-runtime-diagnostics-v66-collision-v1' });
      expect(
        inspection
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'image_attachments'",
          )
          .get(),
      ).toEqual({ name: 'image_attachments' });
      expect(inspection.pragma('foreign_key_check')).toEqual([]);
      inspection.close();
      migrated.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.close();
    });

    it('bridges the known image-attachment v64 collision without losing drafts', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('legacy v64 image attachment');
      const attachment = persistence.createDraftImageAttachment({
        taskId: task.id,
        fileName: 'preserved.png',
        mimeType: 'image/png',
        bytes: Buffer.from('preserved legacy attachment'),
      });
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
        DROP TRIGGER image_attachments_state_insert_guard;
        DROP TRIGGER image_attachments_state_update_guard;
        DROP INDEX image_attachments_message_ordinal_idx;
        ALTER TABLE image_attachments DROP COLUMN message_ordinal;
        DROP TABLE runtime_failure_diagnostics;
        ALTER TABLE tasks DROP COLUMN goal_updated_at;
        ALTER TABLE tasks DROP COLUMN goal_started_at;
        ALTER TABLE tasks DROP COLUMN goal_time_used_seconds;
        ALTER TABLE tasks DROP COLUMN goal_tokens_used;
        ALTER TABLE tasks DROP COLUMN goal_token_budget;
        ALTER TABLE tasks DROP COLUMN goal_status;
        DELETE FROM schema_migrations WHERE version IN (67, 68, 69);
        UPDATE schema_migrations SET checksum = 'image-attachment-drafts-v64'
          WHERE version = 64;
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.listDraftImageAttachments(task.id)).toEqual([attachment]);
      migrated.close();

      const inspection = new Database(path, { readonly: true });
      expect(inspection.prepare("PRAGMA table_info('tasks')").all()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'goal_status' }),
          expect.objectContaining({ name: 'goal_token_budget' }),
          expect.objectContaining({ name: 'goal_tokens_used' }),
          expect.objectContaining({ name: 'goal_time_used_seconds' }),
          expect.objectContaining({ name: 'goal_started_at' }),
          expect.objectContaining({ name: 'goal_updated_at' }),
        ]),
      );
      expect(
        inspection
          .prepare('SELECT version, checksum FROM schema_migrations WHERE version IN (64, 67)')
          .all(),
      ).toEqual([
        { version: 64, checksum: 'image-attachment-drafts-v64' },
        { version: 67, checksum: 'image-attachment-drafts-v67' },
      ]);
      expect(
        inspection
          .prepare('SELECT lineage FROM schema_migration_compatibility WHERE lineage = ?')
          .get('legacy-image-attachment-v64-collision-v1'),
      ).toEqual({ lineage: 'legacy-image-attachment-v64-collision-v1' });
      expect(inspection.pragma('foreign_key_check')).toEqual([]);
      inspection.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listDraftImageAttachments(task.id)).toEqual([attachment]);
      reopened.close();
    });

    it('converts the legacy Project reference and memory tables during the bridge', () => {
      const { persistence, path } = createPersistence();
      const project = persistence.createProject('legacy memory project');
      persistence.close();

      const legacy = new Database(path);
      legacy.exec(`
        DROP TABLE project_references;
        DROP INDEX IF EXISTS project_memories_project_order_idx;
        DROP TABLE project_memories;
        CREATE TABLE project_reference_files (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          relative_path TEXT NOT NULL,
          workspace_binding_digest TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          content_digest TEXT NOT NULL DEFAULT '',
          UNIQUE(project_id, source_task_id, relative_path)
        );
        CREATE TABLE project_memories (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 4000),
          status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'disabled')),
          source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          source_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO project_memories(
          id, project_id, content, status, source_task_id, source_turn_id,
          revision, created_at, updated_at
        ) VALUES (
          'legacy-memory', '${project.id}', 'legacy content', 'draft', NULL, NULL,
          0, '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z'
        );
        DELETE FROM schema_migrations WHERE version IN (55, 56, 57, 58);
        UPDATE schema_migrations SET checksum = 'real-runtimes-only-v35-migrate-legacy-runtime-records'
          WHERE version = 35;
        UPDATE schema_migrations SET checksum = 'project-context-hub-a1-v36-projects-and-task-membership'
          WHERE version = 36;
        UPDATE schema_migrations SET checksum = 'project-context-hub-v37-references-memories-manifests'
          WHERE version = 37;
        UPDATE schema_migrations SET checksum = 'project-context-hub-v38-reference-content-digest'
          WHERE version = 38;
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_reference_files'",
          )
          .get(),
      ).toBeUndefined();
      expect(inspection.prepare("PRAGMA table_info('project_memories')").all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'local_only' })]),
      );
      expect(
        inspection
          .prepare(
            "SELECT migration_reason FROM project_memories_legacy_v1 WHERE id = 'legacy-memory'",
          )
          .get(),
      ).toEqual({ migration_reason: 'missing_source_task' });
      expect(
        inspection
          .prepare(
            "SELECT content, status, source_task_id, source_turn_id, revision FROM project_memories WHERE id = 'legacy-memory'",
          )
          .get(),
      ).toMatchObject({
        content: 'legacy content',
        status: 'disabled',
        revision: 1,
      });
      const migratedMemory = inspection
        .prepare(
          "SELECT source_task_id, source_turn_id FROM project_memories WHERE id = 'legacy-memory'",
        )
        .get() as { source_task_id: string; source_turn_id: string };
      expect(migratedMemory.source_task_id).toEqual(expect.any(String));
      expect(migratedMemory.source_turn_id).toEqual(expect.any(String));
      expect(
        inspection
          .prepare('SELECT 1 FROM turns WHERE id = ? AND task_id = ?')
          .get(migratedMemory.source_turn_id, migratedMemory.source_task_id),
      ).toEqual({ 1: 1 });
      inspection.close();
      migrated.close();
    });

    it('still rejects an unknown migration checksum', () => {
      const { persistence, path } = createPersistence();
      persistence.close();
      const tampered = new Database(path);
      tampered
        .prepare('UPDATE schema_migrations SET checksum = ? WHERE version = 35')
        .run('unexpected-checksum');
      tampered.close();

      expect(() => new SqlitePersistenceClient(path)).toThrow('Migration checksum mismatch');
    });

    it('migrates a v1 database with duplicate active turns without crashing', () => {
      const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-migration-'));
      cleanup.push(directory);
      const path = join(directory, 'legacy.sqlite3');
      createLegacyV1Database(path);

      const persistence = new SqlitePersistenceClient(path);
      expect(persistence.interruptActiveTurns()).toBe(1);
      expect(persistence.listEventsAfter('task-1', 0).map((event) => event.seq)).toEqual([1, 2, 3]);
      persistence.close();

      const migrated = new Database(path, { readonly: true });
      expect(
        migrated.prepare('SELECT version FROM schema_migrations ORDER BY version').all(),
      ).toEqual([
        { version: 1 },
        { version: 2 },
        { version: 3 },
        { version: 4 },
        { version: 5 },
        { version: 6 },
        { version: 7 },
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
        { version: 19 },
        { version: 20 },
        { version: 21 },
        { version: 22 },
        { version: 23 },
        { version: 24 },
        { version: 25 },
        { version: 26 },
        { version: 27 },
        { version: 28 },
        { version: 29 },
        { version: 30 },
        { version: 31 },
        { version: 32 },
        { version: 33 },
        { version: 34 },
        { version: 35 },
        { version: 36 },
        { version: 37 },
        { version: 38 },
        { version: 39 },
        { version: 40 },
        { version: 41 },
        { version: 42 },
        { version: 43 },
        { version: 44 },
        { version: 45 },
        { version: 46 },
        { version: 47 },
        { version: 48 },
        { version: 49 },
        { version: 50 },
        { version: 51 },
        { version: 52 },
        { version: 53 },
        { version: 54 },
        { version: 55 },
        { version: 56 },
        { version: 57 },
        { version: 58 },
        { version: 59 },
        { version: 60 },
        { version: 61 },
        { version: 62 },
        { version: 63 },
        { version: 64 },
        { version: 65 },
        { version: 66 },
        { version: 67 },
        { version: 68 },
        { version: 69 },
        { version: 70 },
        { version: 71 },
        { version: 72 },
        { version: 73 },
        { version: 74 },
        { version: 75 },
        { version: 76 },
        { version: 77 },
        { version: 78 },
        { version: 80 },
        { version: 81 },
        { version: 82 },
        { version: 83 },
        { version: 84 },
        { version: 85 },
        { version: 86 },
        { version: 87 },
        { version: 88 },
        { version: 89 },
        { version: 90 },
        { version: 91 },
        { version: 92 },
        { version: 93 },
        { version: 94 },
        { version: 95 },
        { version: 96 },
        { version: 97 },
        { version: 98 },
        { version: 99 },
        { version: 100 },
        { version: 101 },
        { version: 102 },
        { version: 103 },
        { version: 104 },
        { version: 105 },
        { version: 106 },
        { version: 107 },
        { version: 108 },
        { version: 109 },
        { version: 110 },
        { version: 111 },
        { version: 112 },
        { version: 113 },
        { version: 114 },
        { version: 115 },
        { version: 116 },
        { version: 117 },
        { version: 118 },
        { version: 119 },
        { version: 120 },
        { version: 121 },
        { version: 122 },
        { version: 123 },
        { version: 124 },
        { version: 125 },
      ]);
      expect(
        migrated
          .prepare('SELECT web_search_endpoint_url FROM provider_connections WHERE id = ?')
          .get('builtin:codex-cli'),
      ).toEqual({ web_search_endpoint_url: null });
      for (const [table, columns] of [
        ['team_graph_resource_reservations', ['write_claims_json', 'write_claims_digest']],
        [
          'turns',
          [
            'connection_id',
            'requested_provider',
            'requested_model',
            'resolved_provider',
            'resolved_model',
          ],
        ],
        ['agent_threads', ['connection_id', 'requested_provider', 'requested_model']],
        [
          'agents',
          [
            'connection_id',
            'requested_provider',
            'requested_model',
            'parent_agent_id',
            'depth',
            'can_delegate',
            'manager_policy_json',
          ],
        ],
        ['tasks', ['connection_id', 'requested_provider', 'requested_model', 'project_id']],
        ['projects', ['instruction', 'context_epoch']],
        ['input_queue', ['payload_digest']],
        ['messages', ['work_content']],
        ['teams', ['policy_json']],
        ['team_messages', ['execution_id', 'attempt_id']],
        ['team_execution_isolations', ['reclaim_confirmed_at']],
      ] as const) {
        const actual = new Set(
          (
            migrated.prepare(`PRAGMA table_info(${table})`).all() as {
              name: string;
            }[]
          ).map(({ name }) => name),
        );
        for (const column of columns) expect(actual.has(column)).toBe(true);
      }
      const migratedTables = new Set(
        (
          migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
            name: string;
          }[]
        ).map((row) => row.name),
      );
      for (const table of [
        'team_global_limits',
        'team_budget_reservations',
        'team_message_deliveries',
        'team_delivery_events',
        'worker_worktrees',
        'team_mission_step_worktrees',
        'canvas_views',
        'team_executions',
        'team_execution_instructions',
        'team_attempts',
        'team_v2_activity_events',
        'provider_connections',
        'context_seals',
        'context_seal_fragments',
        'project_context_manifest_items',
      ])
        expect(migratedTables.has(table)).toBe(true);
      expect(
        (
          migrated.prepare('SELECT limits_json FROM team_global_limits WHERE id = 1').get() as {
            limits_json: string;
          }
        ).limits_json,
      ).toContain('spawnSlots');
      expect(
        migrated
          .prepare('PRAGMA table_info(agents)')
          .all()
          .map((column) => (column as { name: string }).name),
      ).toEqual(expect.arrayContaining(['write_capable', 'current_activity']));
      expect(
        (
          migrated.prepare("SELECT write_capable FROM agents WHERE id = 'task-1:leader'").get() as {
            write_capable: number;
          }
        ).write_capable,
      ).toBe(0);
      const backfilledTeamIdentity = migrated
        .prepare(
          `SELECT tasks.primary_thread_id, agents.id AS leader_id
           FROM tasks JOIN agents
             ON agents.thread_id = tasks.primary_thread_id AND agents.kind = 'leader'
           WHERE tasks.id = 'task-1'`,
        )
        .get() as { primary_thread_id: string; leader_id: string };
      expect(backfilledTeamIdentity).toEqual({
        primary_thread_id: 'task-1',
        leader_id: 'task-1:leader',
      });
      expect(
        migrated
          .prepare('PRAGMA table_info(context_fragments)')
          .all()
          .map((column) => (column as { name: string }).name),
      ).toEqual([
        'id',
        'task_id',
        'source',
        'trust',
        'token_estimate',
        'created_at',
        'superseded_by_compaction_id',
        'message_id',
      ]);
      expect(
        migrated
          .prepare('PRAGMA table_info(intelligence_steps)')
          .all()
          .map((column) => (column as { name: string }).name),
      ).toEqual([
        'id',
        'task_id',
        'turn_id',
        'ordinal',
        'state',
        'model',
        'effort',
        'context_digest',
        'tool_catalog_digest',
        'policy_epoch',
        'workspace_revision',
        'contract_revision',
        'created_at',
        'updated_at',
      ]);
      expect(
        migrated
          .prepare('PRAGMA table_info(approvals)')
          .all()
          .map((column) => (column as { name: string }).name),
      ).toEqual([
        'id',
        'task_id',
        'turn_id',
        'item_id',
        'call_id',
        'runtime_instance_id',
        'subject_id',
        'provider_name',
        'tool_id',
        'tool_catalog_digest',
        'schema_digest',
        'spec_digest',
        'policy_epoch',
        'capability',
        'resource_json',
        'operation',
        'provider_egress',
        'sandbox_profile',
        'risk',
        'reason_untrusted',
        'display_json',
        'state',
        'decision',
        'challenge_digest',
        'revision',
        'expires_at',
        'requested_at',
        'resolved_at',
        'decision_operation_id',
        'runtime_call_id',
      ]);
      migrated.close();
    });

    describe('canvas view persistence (Slice 6.1)', () => {
      it('validates camera bounds', () => {
        expect(() => validateCanvasCamera({ x: 0, y: 0, scale: 1 })).not.toThrow();
        expect(() => validateCanvasCamera({ x: Number.NaN, y: 0, scale: 1 })).toThrow(
          InvalidCanvasViewError,
        );
        expect(() => validateCanvasCamera({ x: 0, y: 0, scale: 0.04 })).not.toThrow();
        expect(() => validateCanvasCamera({ x: 0, y: 0, scale: 0.173333 })).not.toThrow();
        expect(() => validateCanvasCamera({ x: 0, y: 0, scale: 0.039 })).toThrow(
          InvalidCanvasViewError,
        );
        expect(() => validateCanvasCamera({ x: 0, y: 0, scale: 2 })).toThrow(
          InvalidCanvasViewError,
        );
        expect(() => validateCanvasCamera({ x: 100_000, y: 0, scale: 1 })).toThrow(
          InvalidCanvasViewError,
        );
      });

      it('validates node position bounds', () => {
        expect(() => validateCanvasNodePositions({ a: { x: 10, y: -20 } })).not.toThrow();
        expect(() =>
          validateCanvasNodePositions({ a: { x: Number.POSITIVE_INFINITY, y: 0 } }),
        ).toThrow(InvalidCanvasViewError);
        expect(() => validateCanvasNodePositions({ a: { x: 0, y: 100_000 } })).toThrow(
          InvalidCanvasViewError,
        );
      });

      it('caps node positions at CANVAS_NODE_POSITIONS_MAX_ENTRIES', () => {
        const entries = (count: number): Record<string, { x: number; y: number }> =>
          Object.fromEntries(
            Array.from({ length: count }, (_, i) => [`agent-${i}`, { x: i, y: i }] as const),
          );
        // A Leader + 3 Managers + 27 Workers org is an ordinary Team and has to persist.
        expect(() => validateCanvasNodePositions(entries(31))).not.toThrow();
        expect(() =>
          validateCanvasNodePositions(entries(CANVAS_NODE_POSITIONS_MAX_ENTRIES)),
        ).not.toThrow();
        expect(() =>
          validateCanvasNodePositions(entries(CANVAS_NODE_POSITIONS_MAX_ENTRIES + 1)),
        ).toThrow(InvalidCanvasViewError);
      });

      it('creates then updates a canvas view, bumping revision each save', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        expect(persistence.getCanvasView(task.id)).toBeNull();

        const created = persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 10, y: 20, scale: 0.103 },
          nodePositions: {},
          revision: 0,
        });
        expect(created.revision).toBe(1);
        expect(created.camera).toEqual({ x: 10, y: 20, scale: 0.103 });

        const updated = persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 30, y: 40, scale: 1.1 },
          nodePositions: {},
          revision: created.revision,
        });
        expect(updated.revision).toBe(2);
        expect(persistence.getCanvasView(task.id)).toMatchObject({
          camera: { x: 30, y: 40, scale: 1.1 },
          revision: 2,
        });
        persistence.close();
      });

      it('rejects a save with a stale expected revision', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 0, y: 0, scale: 1 },
          nodePositions: {},
          revision: 0,
        });
        // A second "create" (revision 0) is now stale — a row already exists at revision 1.
        expect(() =>
          persistence.saveCanvasView({
            taskId: task.id,
            camera: { x: 1, y: 1, scale: 1 },
            nodePositions: {},
            revision: 0,
          }),
        ).toThrow(CanvasViewConflictError);
        // A stale revision on an existing row is rejected the same way.
        persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 5, y: 5, scale: 1 },
          nodePositions: {},
          revision: 1,
        });
        expect(() =>
          persistence.saveCanvasView({
            taskId: task.id,
            camera: { x: 9, y: 9, scale: 1 },
            nodePositions: {},
            revision: 1, // now stale — current revision is 2
          }),
        ).toThrow(CanvasViewConflictError);
        expect(persistence.getCanvasView(task.id)?.revision).toBe(2);
        persistence.close();
      });

      it('drops node positions for agent ids that no longer exist for the Task on load', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const leader = persistence.getTaskLeader(task.id);
        persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 0, y: 0, scale: 1 },
          nodePositions: {
            [leader.id]: { x: 11, y: 22 },
            'agent-that-no-longer-exists': { x: 99, y: 99 },
          },
          revision: 0,
        });
        expect(persistence.getCanvasView(task.id)?.nodePositions).toEqual({
          [leader.id]: { x: 11, y: 22 },
        });
        persistence.close();
      });

      it('rejects invalid camera/positions and unknown Tasks', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        expect(() =>
          persistence.saveCanvasView({
            taskId: task.id,
            camera: { x: 0, y: 0, scale: 5 },
            nodePositions: {},
            revision: 0,
          }),
        ).toThrow(InvalidCanvasViewError);
        expect(() =>
          persistence.saveCanvasView({
            taskId: 'missing-task',
            camera: { x: 0, y: 0, scale: 1 },
            nodePositions: {},
            revision: 0,
          }),
        ).toThrow(NotFoundError);
        expect(() => persistence.getCanvasView('missing-task')).toThrow(NotFoundError);
        persistence.close();
      });

      it('rejects a save with more than CANVAS_NODE_POSITIONS_MAX_ENTRIES node positions', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const tooMany: Record<string, { x: number; y: number }> = {};
        for (let i = 0; i <= CANVAS_NODE_POSITIONS_MAX_ENTRIES; i++)
          tooMany[`agent-${i}`] = { x: i, y: i };
        expect(() =>
          persistence.saveCanvasView({
            taskId: task.id,
            camera: { x: 0, y: 0, scale: 1 },
            nodePositions: tooMany,
            revision: 0,
          }),
        ).toThrow(InvalidCanvasViewError);
        persistence.close();
      });

      it('accepts a save at the entry cap even with worst-case entries', () => {
        // The entry cap only means something if a full-cap payload also clears the byte cap: uuid
        // keys and unrounded drag coordinates are the longest entries the Canvas ever sends.
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        const full: Record<string, { x: number; y: number }> = {};
        for (let i = 0; i < CANVAS_NODE_POSITIONS_MAX_ENTRIES; i++)
          full[randomUUID()] = { x: -12345.678901234567, y: -19876.54321098765 };
        const saved = persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 0, y: 0, scale: 1 },
          nodePositions: full,
          revision: 0,
        });
        expect(saved.revision).toBe(1);
        persistence.close();
      });

      it('rejects a save whose serialized node positions exceed the size cap', () => {
        const { persistence } = createPersistence();
        const task = persistence.createTask();
        // Stay under the entry-count cap; blow the byte cap via long agent ids instead.
        const bloated: Record<string, { x: number; y: number }> = {};
        for (let i = 0; i < 4; i++) bloated[`agent-${i}-${'x'.repeat(5_000)}`] = { x: i, y: i };
        expect(() =>
          persistence.saveCanvasView({
            taskId: task.id,
            camera: { x: 0, y: 0, scale: 1 },
            nodePositions: bloated,
            revision: 0,
          }),
        ).toThrow(InvalidCanvasViewError);
        persistence.close();
      });

      it('persists the canvas view across a restart', () => {
        const { persistence, path } = createPersistence();
        const task = persistence.createTask();
        persistence.saveCanvasView({
          taskId: task.id,
          camera: { x: 3, y: 4, scale: 0.9 },
          nodePositions: {},
          revision: 0,
        });
        persistence.close();

        const reopened = new SqlitePersistenceClient(path);
        expect(reopened.getCanvasView(task.id)).toMatchObject({
          camera: { x: 3, y: 4, scale: 0.9 },
          revision: 1,
        });
        reopened.close();
      });
    });
  });
else
  describe('SqlitePersistenceClient v27 Electron ABI bridge', () => {
    it('keeps child reporting diagnostics bounded and excludes raw errors, paths and response data', () => {
      const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-persistence-report-test-'));
      cleanup.push(directory);
      const file = join(directory, 'report.json');
      expect(persistenceBridgeReportSummary(file)).toBe('report=missing');
      writeFileSync(
        file,
        JSON.stringify({
          numTotalTests: 8,
          numPassedTests: 1,
          numFailedTests: 7,
          numPendingTests: 0,
          numRuntimeErrorTestSuites: 1,
          testResults: [
            {
              name: 'PRIVATE_PATH',
              message: 'PRIVATE_ERROR',
              assertionResults: Array.from({ length: 7 }, () => ({
                status: 'failed',
                title: `bounded\n${'x'.repeat(200)}`,
                failureMessages: ['PRIVATE_RESPONSE'],
                fullName: 'PRIVATE_PROMPT',
              })),
            },
          ],
        }),
      );
      const summary = persistenceBridgeReportSummary(file);
      expect(summary).not.toMatch(/PRIVATE_|\\n/u);
      const childFailure = Object.assign(
        new Error('PRIVATE_PATH PRIVATE_STDERR [vitest-worker]: Timeout calling "onTaskUpdate"'),
        {
          stdout: 'PRIVATE_STDOUT',
          stderr: 'PRIVATE_STDERR',
          code: 1,
          killed: false,
          signal: 'SIGTERM',
        },
      );
      const safeFailure = persistenceBridgeFailure(childFailure, file);
      // Serialize every own Error property, including stack/cause if a future change adds one.
      const serializedFailure = JSON.stringify(
        safeFailure,
        Object.getOwnPropertyNames(safeFailure),
      );
      expect(serializedFailure).not.toContain('PRIVATE_');
      expect(safeFailure.cause).toBeUndefined();
      expect(safeFailure.message).toContain('"rpcTimeout":true');
      expect(safeFailure.message).toContain('"code":1');
      expect(safeFailure.message).toContain('"signal":"SIGTERM"');
      expect(JSON.parse(summary)).toMatchObject({
        report: 'available',
        counts: {
          numTotalTests: 8,
          numPassedTests: 1,
          numFailedTests: 7,
          numPendingTests: 0,
          numRuntimeErrorTestSuites: 1,
        },
      });
      expect(JSON.parse(summary).failedTitles).toHaveLength(5);
      expect(JSON.parse(summary).failedTitles.every((title: string) => title.length === 120)).toBe(
        true,
      );
      writeFileSync(file, 'INVALID_PRIVATE_REPORT');
      expect(persistenceBridgeReportSummary(file)).toBe('report=unreadable');
      writeFileSync(file, 'x'.repeat(2 * 1024 * 1024 + 1));
      expect(persistenceBridgeReportSummary(file)).toBe('report=oversized');
    });

    it(
      'runs the SQLite integration suite with the bundled Electron Node ABI',
      async () => {
        // The Windows child can exceed Vitest's 60s RPC deadline. Keep this worker's event loop
        // available to receive reporting acknowledgements while SQLite tests run in Electron.
        const reportDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-persistence-report-'));
        const reportFile = join(reportDirectory, 'report.json');
        const gapFile = join(reportDirectory, 'gap.json');
        try {
          await promisify(execFile)(
            electronTestExecutablePath(),
            [
              join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
              'run',
              'src/main/persistence.test.ts',
              '--reporter=default',
              '--reporter=json',
              `--outputFile.json=${reportFile}`,
            ],
            {
              cwd: process.cwd(),
              encoding: 'utf8',
              env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                SPRINT_CODER_ELECTRON_DB_TEST: '1',
                SPRINT_CODER_BRIDGE_GAP_FILE: gapFile,
              },
              timeout: persistenceBridgeTimeoutMs,
              maxBuffer: 10 * 1024 * 1024,
            },
          );
        } catch (error) {
          // Keep the child failure authoritative. A reporting timeout otherwise exposes only
          // stderr, losing whether SQLite assertions ran. Do not print raw stdout/report errors.
          throw persistenceBridgeFailure(error, reportFile, gapFile);
        } finally {
          try {
            rmSync(reportDirectory, { recursive: true, force: true });
          } catch {
            // An OS lock on diagnostic output must not mask the authoritative child result or
            // expose a raw cleanup error/path. This directory contains only test-owned reports.
          }
        }
      },
      persistenceBridgeTimeoutMs + 5_000,
    );
  });

if (runsWithElectronAbi)
  describe('archiving a Task that still moves (issue #1225)', () => {
    function refusedWork(action: () => unknown): unknown {
      try {
        action();
      } catch (error) {
        expect(error).toBeInstanceOf(TaskStillRunningError);
        return (error as TaskStillRunningError).work;
      }
      throw new Error('archive was not refused');
    }

    it('refuses while a Turn runs, archives once it ended, and always restores', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('running Turn');
      const turn = persistence.startTurn(task.id, 'まだ動いている');
      expect(persistence.getTaskRecordedWork(task.id)).toEqual({
        turn: true,
        team: false,
        workers: 0,
      });
      expect(refusedWork(() => persistence.setArchived(task.id, true))).toEqual({
        turn: true,
        team: false,
        workers: 0,
        commands: 0,
      });
      // The refusal changed nothing.
      expect(persistence.getTask(task.id).archived).toBe(false);
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        persistence.changeStage(task.id, turn.turnId, stage);
      expect(() => persistence.setArchived(task.id, true)).toThrow(TaskStillRunningError);
      persistence.cancelTurn(task.id, turn.turnId);
      expect(persistence.getTaskRecordedWork(task.id).turn).toBe(false);
      expect(persistence.setArchived(task.id, true).archived).toBe(true);
      // A restore is never refused, even with a Turn running in the archived Task again.
      persistence.startTurn(task.id, 'archive 後の発言');
      expect(persistence.setArchived(task.id, false).archived).toBe(false);
      persistence.close();
    });

    it('refuses while the Team has a Worker not yet stopped, after the Leader’s Turn ended', () => {
      const { persistence } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      const task = persistence.createTask('running Team');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const workers = ['reviewer', 'tester'].map((role) =>
        persistence.registerTeamWorker({
          teamId: team.id,
          role,
          objective: `${role} の作業`,
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'summary',
        }),
      );
      expect(refusedWork(() => persistence.setArchived(task.id, true))).toEqual({
        turn: false,
        team: true,
        workers: 2,
        commands: 0,
      });
      persistence.transitionWorkerState(workers[0]!.id, 'stopped');
      expect(persistence.getTaskRecordedWork(task.id)).toEqual({
        turn: false,
        team: true,
        workers: 1,
      });
      persistence.transitionWorkerState(workers[1]!.id, 'stopped');
      expect(persistence.getTaskRecordedWork(task.id)).toEqual({
        turn: false,
        team: false,
        workers: 0,
      });
      expect(persistence.setArchived(task.id, true).archived).toBe(true);
      persistence.close();
    });

    it('counts a Worker hired again into an ended Team while it starts (the Team still reads completed)', () => {
      const { persistence } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      const task = persistence.createTask('Team hired again');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const hire = (role: string) =>
        persistence.registerTeamWorker({
          teamId: team.id,
          role,
          objective: `${role} の作業`,
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'summary',
        });
      const first = hire('reviewer');
      persistence.transitionWorkerState(first.id, 'stopped');
      for (const state of ['active', 'winding_down', 'completed'] as const)
        persistence.transitionTeamState(team.id, state);
      // The ended Team holds nothing that moves.
      expect(persistence.getTaskRecordedWork(task.id)).toEqual({
        turn: false,
        team: false,
        workers: 0,
      });
      // The Leader hires again: the Worker starts while the Team is re-formed only afterwards
      // (`TeamCoordinator.hireWorker`: `spawning`, `runtime.start`, then `reformEndedTeam`).
      const again = hire('tester');
      persistence.transitionWorkerState(again.id, 'spawning');
      expect(persistence.getTeam(team.id).state).toBe('completed');
      expect(refusedWork(() => persistence.setArchived(task.id, true))).toEqual({
        turn: false,
        team: true,
        workers: 1,
        commands: 0,
      });
      expect(persistence.getTask(task.id).archived).toBe(false);
      persistence.close();
    });

    it('counts a Worker hired again into a failed Team while it starts (the Team still reads failed)', () => {
      const { persistence } = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      const task = persistence.createTask('Team hired again after a failure');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const hire = (role: string) =>
        persistence.registerTeamWorker({
          teamId: team.id,
          role,
          objective: `${role} の作業`,
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'summary',
        });
      const first = hire('reviewer');
      persistence.transitionWorkerState(first.id, 'spawning');
      persistence.transitionWorkerState(first.id, 'failed');
      persistence.transitionTeamState(team.id, 'failed');
      expect(persistence.getTaskRecordedWork(task.id)).toEqual({
        turn: false,
        team: false,
        workers: 0,
      });
      // Issue #1269: the hire starts while the Team still reads failed (#1259 counts the Worker).
      const again = hire('tester');
      persistence.transitionWorkerState(again.id, 'spawning');
      expect(persistence.getTeam(team.id).state).toBe('failed');
      expect(refusedWork(() => persistence.setArchived(task.id, true))).toEqual({
        turn: false,
        team: true,
        workers: 1,
        commands: 0,
      });
      expect(persistence.getTask(task.id).archived).toBe(false);
      // Re-forming keeps the failed Worker as stopped history, and the new Worker still counts.
      expect(persistence.reformEndedTeam(team.id, again.id).state).toBe('forming');
      const agents = persistence.getTeamSnapshot(team.id).agents;
      expect(agents.find(({ id }) => id === first.id)?.state).toBe('stopped');
      expect(agents.find(({ id }) => id === again.id)?.state).toBe('spawning');
      expect(
        persistence
          .listTeamV2Activity(team.id)
          .filter(({ type }) => type === 'worker_stopped')
          .map(({ subjectAgentId, payload }) => [subjectAgentId, payload]),
      ).toEqual([[first.id, { from: 'failed', to: 'stopped', reason: 'team_reformed' }]]);
      expect(refusedWork(() => persistence.setArchived(task.id, true))).toMatchObject({
        team: true,
        workers: 1,
      });
      persistence.close();
    });

    it('re-forms a failed Team only through a hire, and only while its run left nothing unsettled (issue #1269)', () => {
      const { persistence } = createPersistence();
      const task = persistence.createTask('failed Team with a Worker still at work');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const input = (role: string) => ({
        teamId: team.id,
        role,
        objective: `${role} の作業`,
        parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
        contextInheritancePolicy: 'summary' as const,
      });
      const lingering = persistence.registerTeamWorker(input('lingering'));
      persistence.transitionTeamState(team.id, 'failed');
      // A plain state change never reopens it.
      expect(() => persistence.transitionTeamState(team.id, 'forming')).toThrow(
        'A failed Team is re-formed only by hiring a Worker',
      );
      expect(persistence.listFailedTeamRehireBlockers(team.id)).toEqual([
        { kind: 'workers', count: 1 },
      ]);
      // The hiring Worker itself is not a leftover.
      expect(persistence.listFailedTeamRehireBlockers(team.id, lingering.id)).toEqual([]);
      let refusal: unknown;
      try {
        persistence.registerTeamWorker(input('new'));
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(TeamRehireBlockedError);
      expect((refusal as Error).message).toBe(
        'このタスクの Team は失敗で終わりましたが、失敗した Team の残りが片付いていないため、新しい Worker を雇えません（Team は失敗のままです）。残っているもの: 止まっていない Worker 1 人。Team の画面で、再開待ちの作業を再開して終わらせるか、「すべて停止」で止めてください。片付いてから、もう一度 Worker を雇ってください。',
      );
      expect(persistence.getTeamSnapshot(team.id).agents.map(({ role }) => role)).not.toContain(
        'new',
      );
      expect(() => persistence.reformEndedTeam(team.id, 'another-agent')).toThrow(
        TeamRehireBlockedError,
      );
      expect(persistence.getTeam(team.id).state).toBe('failed');
      expect(
        persistence.getTeamSnapshot(team.id).agents.find(({ id }) => id === lingering.id)?.state,
      ).toBe('invited');

      persistence.transitionWorkerState(lingering.id, 'stopped');
      const fresh = persistence.registerTeamWorker(input('fresh'));
      persistence.transitionWorkerState(fresh.id, 'spawning');
      expect(persistence.reformEndedTeam(team.id, fresh.id).state).toBe('forming');
      persistence.close();
    });

    it('lets a Team the startup recovery failed be hired into again', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('Team failed by the startup recovery');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const input = (role: string) => ({
        teamId: team.id,
        role,
        objective: `${role} の作業`,
        parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
        contextInheritancePolicy: 'summary' as const,
      });
      const interrupted = persistence.registerTeamWorker(input('interrupted'));
      persistence.transitionWorkerState(interrupted.id, 'spawning');
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      try {
        reopened.recoverTeamsOnStartup(new Date().toISOString());
        expect(reopened.getTeam(team.id).state).toBe('failed');
        expect(
          reopened.getTeamSnapshot(team.id).agents.find(({ id }) => id === interrupted.id)?.state,
        ).toBe('stopped');
        expect(reopened.listFailedTeamRehireBlockers(team.id)).toEqual([]);
        const fresh = reopened.registerTeamWorker(input('fresh'));
        reopened.transitionWorkerState(fresh.id, 'spawning');
        expect(reopened.reformEndedTeam(team.id, fresh.id).state).toBe('forming');
      } finally {
        reopened.close();
      }
    });

    it('counts, refuses a re-hire for, and recovers a Worker in exactly the states listed before the list was derived (issue #1283)', () => {
      // The five states the three queries spelled out before they took the domain's list.
      const listedBefore = ['invited', 'spawning', 'ready', 'busy', 'waiting'];
      const { persistence, path } = createPersistence();
      const fixtures = workerStates.map((state) => {
        const task = persistence.createTask(`Worker in ${state}`);
        const team = persistence.promoteTaskToTeam(task.id);
        persistence.transitionTeamState(team.id, 'forming');
        const worker = persistence.registerTeamWorker({
          teamId: team.id,
          role: state,
          objective: `${state} の作業`,
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'summary',
        });
        return { state, taskId: task.id, teamId: team.id, workerId: worker.id };
      });
      persistence.close();
      // Every state at once, the stored way: no Turn, execution or mission is left behind to
      // blur which state a count came from.
      const raw = new Database(path);
      const setState = raw.prepare('UPDATE agents SET state = ? WHERE id = ?');
      for (const { state, workerId } of fixtures) setState.run(state, workerId);
      raw.close();

      const reopened = new SqlitePersistenceClient(path);
      try {
        for (const { state, taskId, teamId, workerId } of fixtures) {
          const counted = listedBefore.includes(state) ? 1 : 0;
          expect(reopened.getTaskRecordedWork(taskId), state).toEqual({
            turn: false,
            team: counted === 1,
            workers: counted,
          });
          expect(reopened.listFailedTeamRehireBlockers(teamId), state).toEqual(
            counted === 1 ? [{ kind: 'workers', count: 1 }] : [],
          );
          // The hiring Worker itself never blocks, whatever its state.
          expect(reopened.listFailedTeamRehireBlockers(teamId, workerId), state).toEqual([]);
        }
        expect(reopened.recoverTeamsOnStartup(new Date().toISOString()).workers).toBe(
          listedBefore.length,
        );
        const after = new Map(
          fixtures.map(({ teamId, workerId }) => [
            workerId,
            reopened.getTeamSnapshot(teamId).agents.find(({ id }) => id === workerId)?.state,
          ]),
        );
        // Recovery stops each Worker still at work (none has an execution to resume) and leaves the
        // finished ones as they were.
        for (const { state, workerId } of fixtures)
          expect(after.get(workerId), state).toBe(listedBefore.includes(state) ? 'stopped' : state);
      } finally {
        reopened.close();
      }
    });

    it('archives a Task with nothing moving, canceling only the record of a run already gone', () => {
      const { persistence, path } = createPersistence();
      const task = persistence.createTask('idle Task');
      const turn = persistence.startTurn(task.id, 'dev server を起動');
      persistence.createBackgroundActivity({
        id: 'activity-gone',
        taskId: task.id,
        ownerThreadId: task.id,
        ownerTurnId: turn.turnId,
        kind: 'command',
        wakePolicy: 'nextSafePoint',
        requiredCapabilities: ['shell.execute'],
        volumeQuotaBytes: 64_000,
        createdAt: '2026-11-14T00:00:00.000Z',
      });
      persistence.transitionBackgroundActivity(
        'activity-gone',
        'running',
        '2026-11-14T00:00:01.000Z',
      );
      persistence.cancelTurn(task.id, turn.turnId);
      // The recorded Turn and Team are all the database knows; a command's process is Main's.
      expect(persistence.setArchived(task.id, true).archived).toBe(true);
      persistence.close();
      const raw = new Database(path, { readonly: true });
      expect(
        raw.prepare("SELECT state FROM background_activities WHERE id = 'activity-gone'").get(),
      ).toEqual({ state: 'canceled' });
      raw.close();
    });
  });

function persistenceBridgeGapSummary(gapFile: string | undefined): string {
  if (gapFile === undefined) return 'gap=none';
  try {
    if (!existsSync(gapFile)) return 'gap=missing';
    if (statSync(gapFile).size > 512) return 'gap=oversized';
    const values = parseGapSnapshot(readFileSync(gapFile, 'utf8'));
    if (values === null) return 'gap=invalid';
    // Staleness of the last child write, on the parent's real clock: a large value with small
    // child gaps means the child stopped writing; it does not by itself identify why.
    const ageMs = Math.max(0, Date.now() - (values[3] ?? 0));
    return `gap=${JSON.stringify(values)}; gapWriteAgeMs=${ageMs}`;
  } catch {
    return 'gap=unreadable';
  }
}

function commandOutputFixture(): { executable: string; argv: string[] } {
  // Some Linux runner images expose printf through a hardlinked multicall binary. Exercise the
  // supported sealed-command contract with a canonical shell and its builtin, keeping the
  // production hardlink refusal intact.
  return process.platform === 'linux'
    ? { executable: realpathSync('/bin/sh'), argv: ['-c', "printf 'command-ok\\n'"] }
    : { executable: '/usr/bin/printf', argv: ['command-ok\\n'] };
}

function persistenceBridgeFailure(error: unknown, reportFile: string, gapFile?: string): Error {
  const failure: Record<string, number | string | boolean> = {};
  if (process.platform === 'linux') {
    try {
      const fixture = statSync('/usr/bin/printf');
      failure['printfLinks'] = fixture.nlink;
      failure['printfRootOwned'] = fixture.uid === 0;
      failure['printfWritable'] = (fixture.mode & 0o022) !== 0;
      failure['printfCanonical'] = realpathSync('/usr/bin/printf') === '/usr/bin/printf';
    } catch {
      failure['printfUnavailable'] = true;
    }
  }
  if (typeof error === 'object' && error !== null) {
    const source = error as Record<string, unknown>;
    const code = source['code'];
    if (
      (typeof code === 'number' && Number.isSafeInteger(code)) ||
      (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code))
    )
      failure['code'] = code;
    if (typeof source['killed'] === 'boolean') failure['killed'] = source['killed'];
    if (typeof source['signal'] === 'string' && /^SIG[A-Z]{1,16}$/u.test(source['signal']))
      failure['signal'] = source['signal'];
    failure['rpcTimeout'] =
      typeof source['message'] === 'string' &&
      source['message'].includes('[vitest-worker]: Timeout calling "onTaskUpdate"');
  }
  // Vitest prints Error.cause and execFile's message includes raw stderr. Retain the failure
  // classification, never the child error or its stdout/stderr/path-bearing properties.
  return new Error(
    `SQLite Electron bridge failed; child=${JSON.stringify(failure)}; ${persistenceBridgeReportSummary(reportFile)}; ${persistenceBridgeGapSummary(gapFile)}`,
  );
}

function persistenceBridgeReportSummary(reportFile: string): string {
  try {
    if (!existsSync(reportFile)) return 'report=missing';
    if (statSync(reportFile).size > 2 * 1024 * 1024) return 'report=oversized';
    const report: unknown = JSON.parse(readFileSync(reportFile, 'utf8'));
    if (typeof report !== 'object' || report === null || Array.isArray(report))
      return 'report=invalid';
    const record = report as Record<string, unknown>;
    const counts: Record<string, number> = {};
    for (const key of [
      'numTotalTests',
      'numPassedTests',
      'numFailedTests',
      'numPendingTests',
      'numRuntimeErrorTestSuites',
    ]) {
      const value = record[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        counts[key] = value;
    }
    const failedTitles: string[] = [];
    if (Array.isArray(record['testResults'])) {
      for (const suite of record['testResults']) {
        if (typeof suite !== 'object' || suite === null || !Array.isArray(suite.assertionResults))
          continue;
        for (const assertion of suite.assertionResults) {
          if (failedTitles.length >= 5) break;
          if (
            typeof assertion !== 'object' ||
            assertion === null ||
            assertion.status !== 'failed' ||
            typeof assertion.title !== 'string'
          )
            continue;
          failedTitles.push(assertion.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 120));
        }
      }
    }
    return JSON.stringify({ report: 'available', counts, failedTitles });
  } catch {
    return 'report=unreadable';
  }
}

async function createCommitOrderFixture(
  scenario: 'delayed cleanup' | 'equal timestamps' | 'clock rollback',
) {
  const { persistence, path } = createPersistence();
  const task = persistence.createTask();
  const turn = persistence.startTurn(task.id, 'edit A to B to C');
  const workspaceFile = join(dirname(path), 'commit-order.txt');
  writeFileSync(workspaceFile, 'A');
  const artifacts = await EditArtifactStore.open({
    rootPath: join(dirname(path), 'commit-order-artifacts'),
    quotaBytes: 4096,
  });
  const store = new PersistenceEditSagaStore(persistence);
  // Prepare the eventual last writer first: preparation order cannot substitute for commit order.
  store.create(
    await stageEditSagaRequest(
      {
        id: 'a-second',
        taskId: task.id,
        turnId: turn.turnId,
        operationId: 'a-second-operation',
        plan: persistedEditPlan('B', 'C', workspaceFile, workspaceFile),
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      artifacts,
    ),
  );
  const clock = vi.spyOn(Date, 'now');
  const commit = async (id: string, from: string, to: string) => {
    const executor = new EditSagaExecutor(
      store,
      fileBoundary(workspaceFile, artifacts, from, to),
      artifacts,
      {
        hit(point) {
          if (point.kind === 'afterTerminalBeforeCleanup')
            throw new EditSagaCrashError('defer cleanup');
        },
      },
    );
    await expect(
      executor.apply({
        id,
        taskId: task.id,
        turnId: turn.turnId,
        operationId: `${id}-operation`,
        plan: persistedEditPlan(from, to, workspaceFile, workspaceFile),
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(EditSagaCrashError);
    return persistence.getEditSaga(id);
  };
  try {
    clock.mockReturnValue(Date.parse('2026-07-23T00:00:02.000Z'));
    const first = await commit('z-first', 'A', 'B');
    if (scenario === 'clock rollback')
      clock.mockReturnValue(Date.parse('2026-07-23T00:00:01.000Z'));
    if (scenario === 'delayed cleanup')
      clock.mockReturnValue(Date.parse('2026-07-23T00:00:03.000Z'));
    const second = await commit('a-second', 'B', 'C');
    if (scenario === 'delayed cleanup') {
      expect(Date.parse(first.updatedAt)).toBeLessThan(Date.parse(second.updatedAt));
      clock.mockReturnValue(Date.parse('2026-07-23T00:00:04.000Z'));
      await new EditSagaExecutor(store, fileBoundary(workspaceFile, artifacts), artifacts).recover(
        first.id,
      );
      expect(persistence.getEditSaga(first.id).artifactCleanupPending).toBe(false);
      expect(Date.parse(persistence.getEditSaga(first.id).updatedAt)).toBeGreaterThan(
        Date.parse(second.updatedAt),
      );
    } else if (scenario === 'equal timestamps') {
      expect(first.updatedAt).toBe(second.updatedAt);
    } else {
      expect(Date.parse(first.updatedAt)).toBeGreaterThan(Date.parse(second.updatedAt));
    }
    return { persistence, path, workspaceFile, first, second, artifacts };
  } finally {
    clock.mockRestore();
  }
}

async function commitIsolatedWorkerEdit(input: {
  phase: 'running' | 'integrating' | 'completed';
  repositoryState: 'active' | 'ready' | 'integrated' | 'cleaned';
  recordVerification: boolean;
  operation?: 'update' | 'delete';
  realIsolatedIdentity?: boolean;
  verifyBeforeIntegration?: boolean;
  tamperBeforeVerification?: boolean;
  rewriteInLaterTurn?: boolean;
}): Promise<{
  persistence: SqlitePersistenceClient;
  path: string;
  taskId: string;
  turnId: string;
  sagaId: string;
  earlierTurnId: string;
  earlierSagaId: string;
  executionId: string;
  worktreePath: string;
  verifications: readonly (readonly string[])[];
}> {
  const { persistence, path } = createPersistence();
  const operation = input.operation ?? 'update';
  const verifications: (readonly string[])[] = [];
  try {
    persistence.setRuntime('codex');
    persistence.setModel('gpt-5.6-terra');
    const task = persistence.createTask('issue 516');
    const workspacePath = join(dirname(path), 'issue-516-workspace');
    const worktreePath = join(dirname(path), 'issue-516-worktree');
    mkdirSync(workspacePath);
    mkdirSync(worktreePath);
    const sourceIdentity = currentWorkspaceRootIdentityDigest(workspacePath);
    if (sourceIdentity === null) throw new Error('workspace root identity missing');
    const sourceKey = bindMutationWorkspace(persistence, task.id, workspacePath, sourceIdentity);
    const team = persistence.promoteTaskToTeam(task.id);
    persistence.transitionTeamState(team.id, 'forming');
    const leader = persistence.getTaskLeader(task.id);
    const worker = persistence.registerTeamWorker({
      teamId: team.id,
      role: 'implementer',
      objective: 'Write one file inside the isolated worktree.',
      parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
      contextInheritancePolicy: 'summary',
      writeCapable: true,
    });
    const execution = persistence.createTeamExecution({
      teamId: team.id,
      assigneeAgentId: worker.id,
      createdByAgentId: leader.id,
      instruction: 'Create the file in the isolated worktree.',
      accessMode: 'workspace-write',
      now: '2026-07-23T00:00:00.000Z',
    });
    const turn = persistence.startTurn(task.id, 'Worker に隔離 worktree でファイルを作らせる');
    const root = persistence.readTurnWorkspaceSetForTask(task.id, turn.turnId)?.roots[0];
    if (root === undefined) throw new Error('sealed turn root missing');
    const isolatedIdentity = (() => {
      if (input.realIsolatedIdentity !== true) return '5'.repeat(64);
      const digest = currentWorkspaceRootIdentityDigest(worktreePath);
      expect(digest).not.toBeNull();
      if (digest === null) throw new Error('isolated root identity missing');
      return digest;
    })();
    const isolatedMutationKey = '7'.repeat(64);
    const editedName = operation === 'delete' ? 'doomed.txt' : 'created.txt';
    const activeRepository = {
      ordinal: 1,
      repoPath: workspacePath,
      worktreePath,
      baseHead: 'a'.repeat(40),
      workerHead: null,
      integratedHead: null,
      state: 'active' as const,
      changedFiles: [editedName],
    };
    persistence.createTeamExecutionIsolation({
      executionId: execution.id,
      repositories: [activeRepository],
      roots: [
        {
          rootId: root.rootId,
          rootLabel: root.label,
          role: 'primary',
          repositoryOrdinal: 1,
          sourcePath: workspacePath,
          isolatedPath: worktreePath,
          identity: sourceIdentity,
          mutationKey: sourceKey,
          isolatedIdentity,
          isolatedMutationKey,
        },
      ],
      now: '2026-07-23T00:00:01.000Z',
    });
    persistence.updateTeamExecutionIsolation({
      executionId: execution.id,
      phase: 'running',
      now: '2026-07-23T00:00:02.000Z',
    });
    const workspaceFile = join(worktreePath, editedName);
    writeFileSync(workspaceFile, operation === 'delete' ? 'doomed' : 'before');
    const artifacts = new PersistenceTestArtifacts();
    const saga = await new EditSagaExecutor(
      new PersistenceEditSagaStore(persistence),
      operation === 'delete'
        ? deleteOnlyBoundary(workspaceFile)
        : fileBoundary(workspaceFile, artifacts),
      artifacts,
      undefined,
      new SqliteEditSagaLeaseGuard(persistence, 'issue-516-lease'),
    ).apply({
      id: 'issue-516-worker-saga',
      taskId: task.id,
      turnId: turn.turnId,
      operationId: 'issue-516-worker-operation',
      plan:
        operation === 'delete'
          ? persistedDeleteOnlyPlan(workspaceFile)
          : persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
      mutationBinding: {
        rootId: root.rootId,
        workspacePath: worktreePath,
        workspaceKey: isolatedMutationKey,
        rootIdentityDigest: isolatedIdentity,
      },
      createdAt: '2026-07-23T00:00:03.000Z',
    });
    expect(saga).toMatchObject({
      state: 'committed',
      rootId: root.rootId,
      workspaceKey: isolatedMutationKey,
      rootIdentityDigest: isolatedIdentity,
    });
    if (input.recordVerification)
      persistence.recordAssuranceVerification({
        taskId: task.id,
        turnId: turn.turnId,
        sagaId: saga.id,
        outcome: 'passed',
        failureClass: null,
        createdAt: new Date(Date.parse(saga.updatedAt) + 1_000).toISOString(),
      });
    let completingTurnId = turn.turnId;
    let completingSaga = saga;
    if (input.rewriteInLaterTurn === true) {
      persistence.completeTurn(task.id, turn.turnId, 'failed');
      const later = persistence.startTurn(task.id, 'Worker の変更を次の Turn で書き直す');
      completingSaga = await new EditSagaExecutor(
        new PersistenceEditSagaStore(persistence),
        fileBoundary(workspaceFile, artifacts, 'after', 'rewritten'),
        artifacts,
        undefined,
        new SqliteEditSagaLeaseGuard(persistence, 'issue-516-later-lease'),
      ).apply({
        // Both Sagas have commit_sequence 1 in their own Turn, and this id sorts first, so ordering
        // across Turns by (commit_sequence, id) would take the earlier Turn's Saga as the last writer.
        id: 'a-issue-516-later-saga',
        taskId: task.id,
        turnId: later.turnId,
        operationId: 'issue-516-later-operation',
        plan: persistedEditPlan('after', 'rewritten', workspaceFile, workspaceFile),
        mutationBinding: {
          rootId: root.rootId,
          workspacePath: worktreePath,
          workspaceKey: isolatedMutationKey,
          rootIdentityDigest: isolatedIdentity,
        },
        createdAt: '2026-07-23T00:00:04.000Z',
      });
      expect(completingSaga).toMatchObject({ state: 'committed', turnId: later.turnId });
      completingTurnId = later.turnId;
    }
    if (input.phase !== 'running') {
      const settled = {
        ...activeRepository,
        workerHead: 'b'.repeat(40),
        integratedHead:
          input.repositoryState === 'integrated' || input.repositoryState === 'cleaned'
            ? 'c'.repeat(40)
            : null,
        state: input.repositoryState,
      };
      persistence.updateTeamExecutionIsolation({
        executionId: execution.id,
        phase: 'finalizing',
        now: '2026-07-23T00:00:05.000Z',
      });
      if (input.tamperBeforeVerification === true) writeFileSync(workspaceFile, 'tampered');
      if (input.verifyBeforeIntegration === true) {
        const verifyAt = (createdAt: string) =>
          persistence.verifyTeamExecutionIsolationEditSagaPostImages({
            executionId: execution.id,
            createdAt,
          });
        verifications.push(
          verifyAt('2026-07-23T00:00:05.100Z'),
          verifyAt('2026-07-23T00:00:05.200Z'),
        );
      }
      persistence.updateTeamExecutionIsolation({
        executionId: execution.id,
        phase: 'integrating',
        repositories: [settled],
        now: '2026-07-23T00:00:06.000Z',
      });
      if (input.phase === 'completed')
        persistence.updateTeamExecutionIsolation({
          executionId: execution.id,
          phase: 'completed',
          now: '2026-07-23T00:00:07.000Z',
        });
    }
    rmSync(worktreePath, { recursive: true, force: true });
    return {
      persistence,
      path,
      taskId: task.id,
      turnId: completingTurnId,
      sagaId: completingSaga.id,
      earlierTurnId: turn.turnId,
      earlierSagaId: saga.id,
      executionId: execution.id,
      worktreePath,
      verifications,
    };
  } catch (error) {
    persistence.close();
    throw error;
  }
}

/**
 * Moves a Worker isolation that `commitIsolatedWorkerEdit` left `running` to `quarantined` the way
 * TeamCoordinator does, then settles its execution (issue #568). `none`: the Worker failed or was
 * canceled before its changes were committed. `worker`: it stopped after finalization, before
 * integration. `integrated`: it was integrated and only the worktree cleanup failed.
 */
function quarantineIsolatedWorkerEdit(
  fixture: { persistence: SqlitePersistenceClient; executionId: string },
  input: {
    heads: 'none' | 'worker' | 'integrated';
    execution: 'failed' | 'canceled' | 'completed' | 'waiting_resume';
  },
): void {
  const { persistence, executionId } = fixture;
  const repository = persistence.getTeamExecutionIsolation(executionId)?.repositories[0];
  if (repository === undefined) throw new Error('isolation repository missing');
  const finalized = { ...repository, workerHead: 'b'.repeat(40), state: 'ready' as const };
  if (input.heads !== 'none') {
    persistence.updateTeamExecutionIsolation({
      executionId,
      phase: 'finalizing',
      repositories: [finalized],
      now: '2026-07-23T00:00:05.000Z',
    });
    persistence.updateTeamExecutionIsolation({
      executionId,
      phase: 'waiting_integration',
      now: '2026-07-23T00:00:05.500Z',
    });
  }
  if (input.heads === 'integrated') {
    persistence.updateTeamExecutionIsolation({
      executionId,
      phase: 'integrating',
      repositories: [{ ...finalized, integratedHead: 'c'.repeat(40), state: 'integrated' }],
      now: '2026-07-23T00:00:06.000Z',
    });
    persistence.updateTeamExecutionIsolation({
      executionId,
      phase: 'completed',
      now: '2026-07-23T00:00:07.000Z',
    });
  }
  const current = persistence.getTeamExecutionIsolation(executionId);
  if (current === null) throw new Error('isolation missing');
  persistence.updateTeamExecutionIsolation({
    executionId,
    phase: 'quarantined',
    repositories: current.repositories.map((settled) => ({
      ...settled,
      state: settled.state === 'cleaned' ? ('cleaned' as const) : ('quarantined' as const),
    })),
    resumeKind: null,
    reason:
      input.heads === 'integrated'
        ? 'Integrated repository worktree remained dirty during cleanup'
        : 'Worker reported failure before integration',
    now: '2026-07-23T00:00:08.000Z',
  });
  const now = '2026-07-23T00:00:09.000Z';
  if (input.execution === 'canceled' || input.execution === 'waiting_resume') {
    persistence.transitionTeamExecution({ executionId, to: input.execution, now });
    return;
  }
  persistence.transitionTeamExecution({
    executionId,
    to: 'queued',
    queueReason: 'global_concurrency',
    now,
  });
  persistence.transitionTeamExecution({ executionId, to: 'running', now });
  persistence.transitionTeamExecution({ executionId, to: input.execution, now });
}

/** The Leader's own edit, bound to the Turn's Workspace root that the Worker isolation copied. */
async function commitLeaderWorkspaceEdit(fixture: {
  persistence: SqlitePersistenceClient;
  taskId: string;
  turnId: string;
  executionId: string;
}): Promise<{ sagaId: string; workspaceFile: string }> {
  const root = fixture.persistence.getTeamExecutionIsolation(fixture.executionId)?.roots[0];
  if (root === undefined) throw new Error('isolation root missing');
  const workspaceFile = join(root.sourcePath, 'leader.txt');
  writeFileSync(workspaceFile, 'before');
  const artifacts = new PersistenceTestArtifacts();
  const saga = await new EditSagaExecutor(
    new PersistenceEditSagaStore(fixture.persistence),
    fileBoundary(workspaceFile, artifacts),
    artifacts,
    undefined,
    new SqliteEditSagaLeaseGuard(fixture.persistence, 'issue-568-leader-lease'),
  ).apply({
    id: 'issue-568-leader-saga',
    taskId: fixture.taskId,
    turnId: fixture.turnId,
    operationId: 'issue-568-leader-operation',
    plan: persistedEditPlan('before', 'after', workspaceFile, workspaceFile),
    mutationBinding: {
      rootId: root.rootId,
      workspacePath: root.sourcePath,
      workspaceKey: root.mutationKey,
      rootIdentityDigest: root.identity,
    },
    createdAt: '2026-07-23T00:00:10.000Z',
  });
  expect(saga).toMatchObject({
    state: 'committed',
    workspaceKey: root.mutationKey,
    rootIdentityDigest: root.identity,
  });
  return { sagaId: saga.id, workspaceFile };
}

type CompletedTurnEvent = ReturnType<SqlitePersistenceClient['completeTurn']>;

function completeLeaderTurn(fixture: {
  persistence: SqlitePersistenceClient;
  taskId: string;
  turnId: string;
}): CompletedTurnEvent {
  for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
    fixture.persistence.changeStage(fixture.taskId, fixture.turnId, stage);
  const event = fixture.persistence.completeTurn(fixture.taskId, fixture.turnId, 'completed');
  expect(event).toMatchObject({ type: 'turn.completed', state: 'completed' });
  return event;
}

function turnDiffPaths(event: CompletedTurnEvent): string[] {
  if (event.type !== 'turn.completed') throw new Error('not a turn.completed event');
  // Only the leaf name: an edit inside the Workspace reads `<root label> › leader.txt`, one outside
  // it keeps its absolute path.
  return event.diff.map(({ path }) => path.split(/[\\/]|\s›\s/).at(-1) ?? path);
}

function refusedTurnCompletion(fixture: {
  persistence: SqlitePersistenceClient;
  taskId: string;
  turnId: string;
}): AcceptanceEvidenceMissingError {
  try {
    fixture.persistence.completeTurn(fixture.taskId, fixture.turnId, 'completed');
  } catch (error) {
    expect(error).toBeInstanceOf(AcceptanceEvidenceMissingError);
    return error as AcceptanceEvidenceMissingError;
  }
  throw new Error('Turn completion was accepted');
}

function persistedEditPlan(
  preImage = 'before',
  postImage = 'after',
  path = 'src/a.ts',
  canonicalPath = '/workspace/src/a.ts',
): PreparedStructuredPatch {
  const facts = {
    version: 1,
    policyEpoch: 0,
    operations: Object.freeze([
      Object.freeze({
        kind: 'update' as const,
        path,
        canonicalPath,
        destination: null,
        canonicalDestination: null,
        revisionTokenId: 'token-1',
        preRevision: Object.freeze({
          identityDigest: '8'.repeat(64),
          contentHash: editHash(preImage),
          size: Buffer.byteLength(preImage),
          mode: 0o100600,
          nlink: 1 as const,
        }),
        preImage,
        postImage,
        preHash: editHash(preImage),
        postHash: editHash(postImage),
      }),
    ]),
  } as const;
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

function persistedTwoStepEditPlan(): PreparedStructuredPatch {
  const operation = (leaf: string, token: string, before: string, after: string) =>
    Object.freeze({
      kind: 'update' as const,
      path: `src/${leaf}`,
      canonicalPath: `/workspace/src/${leaf}`,
      destination: null,
      canonicalDestination: null,
      revisionTokenId: token,
      preRevision: Object.freeze({
        identityDigest: editHash(`identity:${leaf}`),
        contentHash: editHash(before),
        size: Buffer.byteLength(before),
        mode: 0o100600,
        nlink: 1 as const,
      }),
      preImage: before,
      postImage: after,
      preHash: editHash(before),
      postHash: editHash(after),
    });
  const facts = {
    version: 1 as const,
    policyEpoch: 0,
    operations: Object.freeze([
      operation('a.ts', 'token-a', 'before-a', 'after-a'),
      operation('b.ts', 'token-b', 'before-b', 'after-b'),
    ]),
  };
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

function persistedEditPlanForKind(kind: 'add' | 'delete' | 'rename'): PreparedStructuredPatch {
  const content = kind === 'add' ? 'added' : 'before';
  const preRevision =
    kind === 'add'
      ? null
      : Object.freeze({
          identityDigest: editHash(`identity:${kind}`),
          contentHash: editHash(content),
          size: Buffer.byteLength(content),
          mode: 0o100640,
          nlink: 1 as const,
        });
  const operation = Object.freeze({
    kind,
    path: `src/${kind}.ts`,
    canonicalPath: `/workspace/src/${kind}.ts`,
    destination: kind === 'rename' ? 'src/renamed.ts' : null,
    canonicalDestination: kind === 'rename' ? '/workspace/src/renamed.ts' : null,
    revisionTokenId: kind === 'add' ? null : `token-${kind}`,
    preRevision,
    preImage: kind === 'add' ? null : content,
    postImage: kind === 'delete' ? null : content,
    preHash: kind === 'add' ? null : editHash(content),
    postHash: kind === 'delete' ? null : editHash(content),
  });
  const facts = {
    version: 1 as const,
    policyEpoch: 0,
    operations: Object.freeze([operation]),
  };
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

function persistedMkdirPlan(path: string, canonicalPath = path): PreparedStructuredPatch {
  const facts = {
    version: 1 as const,
    policyEpoch: 0,
    operations: Object.freeze([
      Object.freeze({
        kind: 'mkdir' as const,
        path,
        canonicalPath,
        destination: null,
        canonicalDestination: null,
        revisionTokenId: null,
        preRevision: null,
        preImage: null,
        postImage: null,
        preHash: null,
        postHash: null,
      }),
    ]),
  };
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

function editHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function persistedNativeIntentSeed(
  saga: ReturnType<SqlitePersistenceClient['getEditSaga']>,
  token: MutationLeaseToken,
): NativeMutationIntentSeed {
  const step = saga.steps[0]!;
  return createNativeMutationIntentSeed({
    id: 'native-intent-1',
    sagaId: saga.id,
    ordinal: step.ordinal,
    direction: 'forward',
    kind: step.operation.kind,
    operationDigest: editHash(JSON.stringify(step.operation)),
    workspaceKey: token.workspaceKey,
    rootIdentityDigest: token.rootIdentityDigest,
    policyEpoch: token.policyEpoch,
    leaseFence: String(token.fence),
    nativeSessionId: '6'.repeat(32),
    sourceSegments: ['src', 'a.ts'],
    destinationSegments: null,
    expectedSource: {
      state: 'present',
      ...step.operation.preRevision!,
    },
    expectedDestination: { state: 'absent' },
    artifact: {
      artifactId: step.operation.postArtifact!.artifactId,
      contentHash: step.operation.postArtifact!.contentHash,
      size: step.operation.postArtifact!.size,
      expectedMode: step.operation.preRevision!.mode,
    },
    createdAt: '2026-07-23T00:00:01.000Z',
  });
}

function persistedNativeUpdateSeed(
  saga: ReturnType<SqlitePersistenceClient['getEditSaga']>,
  token: MutationLeaseToken,
  ordinal: number,
  direction: 'forward' | 'compensation',
  id: string,
  expectedSource?: NativeMutationRevision,
): NativeMutationIntentSeed {
  const step = saga.steps[ordinal - 1]!;
  const reference =
    direction === 'forward' ? step.operation.postArtifact : step.operation.preArtifact;
  if (reference === null || step.operation.preRevision === null)
    throw new Error('test update operation is missing its artifact binding');
  return createNativeMutationIntentSeed({
    id,
    sagaId: saga.id,
    ordinal,
    direction,
    kind: 'update',
    operationDigest: editHash(JSON.stringify(step.operation)),
    workspaceKey: token.workspaceKey,
    rootIdentityDigest: token.rootIdentityDigest,
    policyEpoch: token.policyEpoch,
    leaseFence: String(token.fence),
    nativeSessionId: '6'.repeat(32),
    sourceSegments: ['src', ordinal === 1 ? 'a.ts' : 'b.ts'],
    destinationSegments: null,
    expectedSource: expectedSource ?? { state: 'present', ...step.operation.preRevision },
    expectedDestination: { state: 'absent' },
    artifact: {
      artifactId: reference.artifactId,
      contentHash: reference.contentHash,
      size: reference.size,
      expectedMode: step.operation.preRevision.mode,
    },
    createdAt: '2026-07-23T00:00:02.000Z',
  });
}

function observeNativeUpdateIntent(
  persistence: SqlitePersistenceClient,
  seed: NativeMutationIntentSeed,
  token: MutationLeaseToken,
  identityDigit: string,
) {
  let intent = persistence.prepareNativeMutationIntent(seed, token, seed.createdAt);
  intent = persistence.updateNativeMutationIntent(
    intent.id,
    intent.revision,
    token,
    seed.createdAt,
    seed.nativeSessionId,
    { state: 'aux_pending' },
  );
  const staged: NativeMutationRevision = {
    state: 'present',
    identityDigest: identityDigit.repeat(64),
    contentHash: intent.temp!.expectedContentHash,
    size: intent.temp!.expectedSize,
    mode: intent.temp!.expectedMode,
    nlink: 1,
  };
  intent = persistence.updateNativeMutationIntent(
    intent.id,
    intent.revision,
    token,
    seed.createdAt,
    seed.nativeSessionId,
    { state: 'aux_observed', auxObservation: staged },
  );
  intent = persistence.updateNativeMutationIntent(
    intent.id,
    intent.revision,
    token,
    seed.createdAt,
    seed.nativeSessionId,
    { state: 'effect_pending' },
  );
  intent = persistence.updateNativeMutationIntent(
    intent.id,
    intent.revision,
    token,
    seed.createdAt,
    seed.nativeSessionId,
    {
      state: 'effect_observed',
      effectObservation: {
        source: staged,
        destination: { state: 'absent' },
        auxiliary: seed.expectedSource,
      },
    },
  );
  return { intent, staged };
}

async function nativeIntentFixture(
  id: string,
  expiresAt = '2026-07-23T00:01:01.000Z',
  preimage = 'before',
  postimage = 'after',
  options: Parameters<typeof createPersistence>[0] = {},
) {
  const { persistence, path } = createPersistence(options);
  const task = persistence.createTask();
  const rootIdentityDigest = '8'.repeat(64);
  const workspaceKey = bindMutationWorkspace(
    persistence,
    task.id,
    '/workspace',
    rootIdentityDigest,
  );
  const turn = persistence.startTurn(task.id, id);
  const saga = persistence.prepareEditSaga(
    await stageEditSagaRequest(
      {
        id: `${id}-saga`,
        taskId: task.id,
        turnId: turn.turnId,
        operationId: `${id}-operation`,
        plan: persistedEditPlan(preimage, postimage),
        createdAt: '2026-07-23T00:00:00.000Z',
      },
      new PersistenceTestArtifacts(),
    ),
  );
  const token = persistence.acquireMutationLease({
    workspaceKey,
    rootIdentityDigest,
    holderInstanceId: `${id}-instance`,
    taskId: task.id,
    turnId: turn.turnId,
    sagaId: saga.id,
    purpose: 'forward',
    policyEpoch: saga.policyEpoch,
    intentDigest: saga.planDigest,
    now: '2026-07-23T00:00:01.000Z',
    expiresAt,
  });
  return { persistence, path, taskId: task.id, saga, token };
}

function persistedObservation(value: string, identityDigest: string): OperationObservation {
  return {
    source: {
      state: 'present',
      revision: { identityDigest, contentHash: editHash(value), size: Buffer.byteLength(value) },
    },
    destination: { state: 'absent' },
  };
}

function fileBoundary(
  filePath: string,
  artifacts: EditArtifactRepository,
  expectedBefore = 'before',
  expectedAfter = 'after',
): EditEffectBoundary {
  const observeValue = (value: string) => persistedObservation(value, `file:${editHash(value)}`);
  return {
    async apply(step: EditSagaStep) {
      if (readFileSync(filePath, 'utf8') !== expectedBefore)
        throw new Error('unexpected pre-image');
      const reference = step.operation.postArtifact;
      if (reference === null) throw new Error('missing post artifact');
      const value = (await artifacts.read(reference)).toString('utf8');
      writeFileSync(filePath, value);
      return observeValue(value);
    },
    async observe() {
      const value = readFileSync(filePath, 'utf8');
      return value === expectedBefore
        ? { state: 'pre' as const, observation: observeValue(value) }
        : value === expectedAfter
          ? { state: 'post' as const, observation: observeValue(value) }
          : { state: 'drift' as const, observation: observeValue(value) };
    },
    async restore(step: EditSagaStep) {
      const reference = step.operation.preArtifact;
      if (reference === null) throw new Error('missing pre artifact');
      const value = (await artifacts.read(reference)).toString('utf8');
      writeFileSync(filePath, value);
      return observeValue(value);
    },
  };
}

/** Delete-only plan, the delete operation of `persistedUpdateAndDeletePlan` on its own. */
function persistedDeleteOnlyPlan(deletePath: string): PreparedStructuredPatch {
  const revision = Object.freeze({
    identityDigest: editHash('identity:batch-delete'),
    contentHash: editHash('doomed'),
    size: Buffer.byteLength('doomed'),
    mode: 0o100600,
    nlink: 1 as const,
  });
  const facts = {
    version: 1 as const,
    policyEpoch: 0,
    operations: Object.freeze([
      Object.freeze({
        kind: 'delete' as const,
        path: deletePath,
        canonicalPath: deletePath,
        destination: null,
        canonicalDestination: null,
        revisionTokenId: 'token-batch-delete',
        preRevision: revision,
        preImage: 'doomed',
        postImage: null,
        preHash: editHash('doomed'),
        postHash: null,
      }),
    ]),
  };
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

/** Applies the delete branch of `updateAndDeleteBoundary` as a whole Saga. */
function deleteOnlyBoundary(deletePath: string): EditEffectBoundary {
  const present = (value: string) => persistedObservation(value, `file:${editHash(value)}`);
  const absent = (): OperationObservation => ({
    source: { state: 'absent' },
    destination: { state: 'absent' },
  });
  return {
    async apply(step: EditSagaStep) {
      if (step.operation.kind !== 'delete') throw new Error('expected a delete operation');
      rmSync(deletePath);
      return absent();
    },
    async observe() {
      return existsSync(deletePath)
        ? { state: 'pre' as const, observation: present('doomed') }
        : { state: 'post' as const, observation: absent() };
    },
    async restore() {
      writeFileSync(deletePath, 'doomed');
      return present('doomed');
    },
  };
}

/** `[update <updatePath>, delete <deletePath>]`, the batch shape a single `apply_patch` can seal. */
function persistedUpdateAndDeletePlan(
  updatePath: string,
  deletePath: string,
): PreparedStructuredPatch {
  const revision = (content: string, name: string) =>
    Object.freeze({
      identityDigest: editHash(`identity:${name}`),
      contentHash: editHash(content),
      size: Buffer.byteLength(content),
      mode: 0o100600,
      nlink: 1 as const,
    });
  const facts = {
    version: 1 as const,
    policyEpoch: 0,
    operations: Object.freeze([
      Object.freeze({
        kind: 'update' as const,
        path: updatePath,
        canonicalPath: updatePath,
        destination: null,
        canonicalDestination: null,
        revisionTokenId: 'token-batch-update',
        preRevision: revision('before', 'batch-update'),
        preImage: 'before',
        postImage: 'after',
        preHash: editHash('before'),
        postHash: editHash('after'),
      }),
      Object.freeze({
        kind: 'delete' as const,
        path: deletePath,
        canonicalPath: deletePath,
        destination: null,
        canonicalDestination: null,
        revisionTokenId: 'token-batch-delete',
        preRevision: revision('doomed', 'batch-delete'),
        preImage: 'doomed',
        postImage: null,
        preHash: editHash('doomed'),
        postHash: null,
      }),
    ]),
  };
  return Object.freeze({ ...facts, digest: structuredPatchDigest(facts) });
}

/** Dispatches each step of a batch Saga to the real filesystem by the operation's own kind. */
function updateAndDeleteBoundary(
  artifacts: EditArtifactStore,
  updatePath: string,
  deletePath: string,
): EditEffectBoundary {
  const present = (value: string) => persistedObservation(value, `file:${editHash(value)}`);
  const absent = (): OperationObservation => ({
    source: { state: 'absent' },
    destination: { state: 'absent' },
  });
  return {
    async apply(step: EditSagaStep) {
      if (step.operation.kind === 'delete') {
        rmSync(deletePath);
        return absent();
      }
      const reference = step.operation.postArtifact;
      if (reference === null) throw new Error('missing post artifact');
      const value = (await artifacts.read(reference)).toString('utf8');
      writeFileSync(updatePath, value);
      return present(value);
    },
    async observe(step: EditSagaStep) {
      if (step.operation.kind === 'delete')
        return existsSync(deletePath)
          ? { state: 'pre' as const, observation: present('doomed') }
          : { state: 'post' as const, observation: absent() };
      const value = readFileSync(updatePath, 'utf8');
      return value === 'before'
        ? { state: 'pre' as const, observation: present(value) }
        : { state: 'post' as const, observation: present(value) };
    },
    async restore(step: EditSagaStep) {
      if (step.operation.kind === 'delete') {
        writeFileSync(deletePath, 'doomed');
        return present('doomed');
      }
      writeFileSync(updatePath, 'before');
      return present('before');
    },
  };
}

function directoryBoundary(directoryPath: string): EditEffectBoundary {
  const observation = (): OperationObservation =>
    existsSync(directoryPath)
      ? {
          source: {
            state: 'present',
            revision: { entryKind: 'directory', identityDigest: editHash(directoryPath) },
          },
          destination: { state: 'absent' },
        }
      : { source: { state: 'absent' }, destination: { state: 'absent' } };
  return {
    async apply() {
      mkdirSync(directoryPath);
      return observation();
    },
    async observe() {
      return existsSync(directoryPath)
        ? { state: 'post' as const, observation: observation() }
        : { state: 'pre' as const, observation: observation() };
    },
    async restore() {
      rmSync(directoryPath, { recursive: true, force: true });
      return observation();
    },
  };
}

function withoutEditRevision<T extends { revision: number }>(value: T): Omit<T, 'revision'> {
  const { revision: _revision, ...rest } = value;
  return rest;
}

function createLegacyV1Database(path: string): void {
  const db = new Database(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES (1, 'chat-alpha-v1-tasks-messages-turns-events', '2026-01-01T00:00:00.000Z');
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      turn_id TEXT, author TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_message_id TEXT NOT NULL REFERENCES messages(id), assistant_message_id TEXT REFERENCES messages(id),
      state TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE turn_events (id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1, type TEXT NOT NULL,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(turn_id, seq));
    CREATE INDEX messages_task_created_idx ON messages(task_id, created_at, id);
    CREATE INDEX turns_task_state_idx ON turns(task_id, state);
    INSERT INTO tasks VALUES ('task-1', 'legacy', 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO messages VALUES ('message-1', 'task-1', 'turn-1', 'user', 'one', '2026-01-01T00:00:00.000Z');
    INSERT INTO messages VALUES ('message-2', 'task-1', 'turn-2', 'user', 'two', '2026-01-01T00:00:01.000Z');
    INSERT INTO turns VALUES ('turn-1', 'task-1', 'message-1', NULL, 'queued', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO turns VALUES ('turn-2', 'task-1', 'message-2', NULL, 'queued', 0, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z');
    INSERT INTO turn_events VALUES (
      'event-1', 'turn-1', 1, 1, 'turn.accepted',
      '{"type":"turn.accepted","taskId":"task-1","turnId":"turn-1","seq":1,"userMessage":{"id":"message-1","taskId":"task-1","turnId":"turn-1","author":"user","content":"one","createdAt":"2026-01-01T00:00:00.000Z"}}',
      '2026-01-01T00:00:00.000Z'
    );
    INSERT INTO turn_events VALUES (
      'event-2', 'turn-2', 1, 1, 'turn.accepted',
      '{"type":"turn.accepted","taskId":"task-1","turnId":"turn-2","seq":1,"userMessage":{"id":"message-2","taskId":"task-1","turnId":"turn-2","author":"user","content":"two","createdAt":"2026-01-01T00:00:01.000Z"}}',
      '2026-01-01T00:00:01.000Z'
    );
  `);
  db.close();
}
