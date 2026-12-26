import { setTimeout as wait } from 'node:timers/promises';
import { assertNotRetiredManagedLocal } from './retired-managed-local';
import { previewGraphSource } from './graph-source-preview';
import { reviewGraphWorkspace } from './graph-workspace-review';
import { assertGraphWriteCoverage, assertGraphWritePathCoverage } from './graph-write-coverage';
import { graphMissionContextFor, prepareGraphStepWriteFootprints } from './graph-mission-review';
import type { GraphMissionCommitInput, GraphMissionRecord } from './graph-mission-record';
import type { GraphResourceReservation } from './graph-resource';
import type { GraphIntegrationHold } from './graph-integration-hold';
import {
  TEAM_RETAINED_WORKTREE_INSPECTION_LIMIT,
  teamDetailSchema,
  teamActivitySummarySchema,
  teamMessageSummarySchema,
  teamRetainedWorktreeInspectionSchema,
  teamRetainedWorktreeListSchema,
  workerCompletionSchema,
  workerReportSchema,
  workerSummarySchema,
  type AccessPreset,
  type EffectiveWorkspaceSet,
  type WorkerActivityEntry,
  type TeamDetail,
  type TeamHireWorkerInput,
  type TeamMessageSummary,
  type TeamActivitySummary,
  type TeamPolicyUpdateInput,
  type TeamContinuePastLimitInput,
  type TeamSwitchLimitRuleInput,
  type TeamLimits,
  type TeamExecutionLimit,
  type TeamAssignMissionInput,
  type TeamMissionCheckpoint,
  type TeamMissionSummary,
  type GraphWorkspaceReview,
  type GraphMissionUpdateInput,
  type GraphMissionUpdateReview,
  type GraphMissionUpdateAgreement,
  type TeamExecutionIsolation,
  type TeamRetainedWorktree,
  type TeamRetainedWorktreeCursor,
  teamRetainedWorktreeListInputSchema,
  type TeamRetainedWorktreeInspection,
  type TeamRetainedWorktreeList,
  type TeamSendMessageInput,
  type ExecutionResolution,
  type ModelSelection,
  type NormalizedProviderUsage,
  type PublicError,
  type ProviderConnection,
  type WorkerCompletion,
  type WorkerReport,
  type WorkerSummary,
  type TeamExclusiveResource,
} from '@sprint-coder/contracts';
import { createHash } from 'node:crypto';
import { lstat, realpath as fsRealpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  assertEnvelopeMatchesClaims,
  assertDelegationAllowed,
  assertTeamMessageRate,
  buildTeamEnvelope,
  TEAM_MESSAGE_RATE_LIMIT,
  baseTeamLimit,
  DEFAULT_TEAM_BUDGET_LIMITS,
  nextTeamLimit,
  parseTeamLimitStopReason,
  switchedTeamBudget,
  TeamBudgetExceededError,
  TeamDelegationError,
  teamLimitRule,
  teamLimitStopReason,
  teamUsageCountedFrom,
  type TeamLimitAmounts,
  type TeamLimitScope,
  type TeamLimitStopReason,
  type ManagerPolicy,
  type TeamExecutionState,
  type TeamEnvelope,
} from '@sprint-coder/domain';
import {
  NO_TEAM_USAGE,
  perTeamLimitKind,
  TeamLimitView,
  teamExecutionPurpose,
  type TeamLimitHold,
} from './team-limit-view';
import { TeamRepeatGuard, waitsForTeam, type WorkerToolCall } from './team-repeat-guard';
import { killProcessTree } from './process-tree';
import { redactSecrets } from './secret-redactor';
import { teamReviewInstruction, teamReviews } from './team-review';
import {
  objectiveWithoutHandover,
  repeatedFailureBeforeResume,
  repeatedFailureFor,
  repeatedlyFailedExecutionIds,
  teamHandover,
  TeamRepeatedFailureError,
} from './team-failure';
import { sendableTeamText } from './provider-disclosure-classifier';
import { safeGitSpawnSync } from './safe-git';
import { secureLogger } from './secure-logger';
import { TeamExecutionScheduler, type TeamExecutionJob } from './team-execution-scheduler';
import {
  checkTeamDependencies,
  planTeamAssignmentOrder,
  TeamDependencyError,
  teamDependenciesMet,
  TEAM_REVISED_APPROACH_MARK,
  type TeamDependencyInput,
  type TeamDependencyRequest,
} from './team-dependencies';
import { TEAM_EXCLUSIVE_MANAGER_MESSAGE } from './team-exclusive';
import { ExpectedTimeClock } from './team-expected-time';
import { TeamInbox } from './team-inbox';
import { TEAM_NUDGE_CONTENT, type TeamMessageKind } from './team-mail';
import { TeamWorkerWatch } from './team-watch';
import { TeamIntegrationScheduler } from './team-integration-scheduler';
import { ConnectionAdmissionController, type ConnectionWaitReason } from './connection-admission';
import {
  DEFAULT_RATE_LIMIT_RETRY_COUNT,
  ProviderRateLimitedError,
  rateLimitRetryDelayMs,
} from './provider-rate-limit-retry';
import type {
  AgentRecord,
  PersistenceClient,
  TeamBudgetReservationRecord,
  TeamBlueprintBindingRecord,
  TeamExecutionRecord,
  TeamExecutionDispatchRecord,
  TeamAttemptStartReason,
  TeamMissionRecord,
  TeamMissionWorktreeRecord,
  TeamExecutionIsolationRecord,
  TeamSnapshot,
  TeamV2ActivityRecord,
} from './persistence';
import { TeamRehireBlockedError } from './persistence';
import {
  WorktreeError,
  WorktreeIntegrationConflictError,
  type WorkerWorktreeManager,
} from './worker-worktree';
import type { WorkspaceWriteLimits } from './workspace-write-limits';
import {
  TeamHireRevokedError,
  TeamWorkspaceRepositoryError,
  workspaceRepositoryProblemOf,
} from './team-workspace-repository';
import {
  RetainedWorktreeError,
  retainedWorktreeBlockedReason,
  retainedWorktreePage,
} from './team-retained-worktrees';
import {
  runtimeWorkspaceSetFromLegacyPath,
  type RuntimeFailureDiagnostic,
  type RuntimeWorkspaceSet,
} from '../runtime-host/protocol';
import { setAwakeTimeout } from '../runtime-host/awake-timeout';
import { currentWorkspaceRootIdentityDigest, workspaceMutationBinding } from './path-guard';
import type { ApprovalWaitObserver } from './tool-broker';
import {
  TEAM_EXECUTION_ESTIMATE,
  reserveTeamExecutionBudget,
  type TeamExecutionBudgetScope,
  type TeamExecutionUsage,
} from './team-execution-budget';

/** Host binding and model-selected result, kept separate from the runtime's write workspace. */
export type TeamResultReadRequest = Readonly<{
  taskId: string;
  parentTurnId: string;
  callerExecutionId: string;
  callerAgentId: string;
  targetExecutionId: string;
  rootId?: string;
  signal?: AbortSignal;
}>;

export type TeamResultReadSource = Readonly<{
  workspace: EffectiveWorkspaceSet;
  rootId: string;
  rootIdentityDigest: string;
  mutationKey: string;
  repositoryPath: string;
  changedFiles: readonly string[];
  executionId: string;
  integratedHead: string;
}>;
import { WORKER_ACTIVITY_LOG_LIMIT, workerActivityEntry } from './worker-activity-log';
import { TeamAttemptUsageRecorder } from './worker-usage';
import {
  desktopControlTeamCursors,
  desktopControlWorker,
  retireDesktopControlWorkerCursor,
} from './desktop-control-session';
import {
  allCriteriaDone,
  confirmWorkerReport,
  judgeWorkerCompletion,
  WRITE_NOT_ATTEMPTED_VERIFICATION,
  workerWriteNotAttempted,
  type WorkerDoneEvidence,
} from './team-worker-criteria';

export { WORKER_SELF_REPORTED_EVIDENCE_PREFIX } from './team-worker-criteria';

export type WorkerRuntimeResult = Readonly<{
  claims?: Readonly<{
    deliveryId?: string;
    sourceAgentId?: string;
    targetAgentId?: string;
  }>;
  completion: unknown;
  usage?: TeamExecutionUsage;
  resolution?: ExecutionResolution;
  providerUsage?: NormalizedProviderUsage;
  /**
   * Set only by the in-process simulation (`DeterministicTeamWorkerRuntime`), which writes no file.
   * Main then does not require a write execution's isolation to have changed (issue #550).
   */
  simulated?: true;
}>;

export type TeamExecutionSubmission = Readonly<{
  executionId: string;
  state: TeamExecutionState;
}>;
export type TeamExecutionAccess = 'read-only' | 'workspace-write';
export type TeamTaskAssignment = Readonly<{
  targetAgentId: string;
  content: string;
  doneCriteria: readonly string[];
  accessMode?: TeamExecutionAccess;
  /** 見込みの分（任意）。過ぎても実行は止めず、画面と頼んだ側に知らせるだけ。 */
  expectedMinutes?: number;
  /** 先に終わる必要がある仕事（任意）。`assignment` はこの配列の中の位置。 */
  dependsOn?: readonly TeamDependencyRequest[];
  reviewOfExecutionId?: string;
  revisedApproach?: string;
}>;
/** One element of a batched assignment (issue #864): its execution, or why it was refused. */
export type TeamBatchAssignmentOutcome =
  | Readonly<{ ok: true; submission: TeamExecutionSubmission }>
  | Readonly<{ ok: false; error: unknown }>;
export type TeamDiagnosticEvent = Readonly<{
  event: string;
  taskId: string;
  teamId: string;
  missionId?: string;
  workerId?: string;
  status?: string;
  result?: string;
}>;
export type TeamContextOwner = Readonly<{
  type: 'turn' | 'team_execution';
  id: string;
}>;

export type ManagerHirePolicy = Readonly<{
  maxDirectChildren: number | null;
  maxDelegationLevels: number;
  allowManagerChildren: boolean;
}>;

type ExecutionInterruptionControl = {
  /** 方針の変更などの途中で止められたら、`cancel` に変わる。 */
  kind: 'steer' | 'cancel' | 'graph-update' | 'limit';
  readonly instruction: string | null;
  /** 上限か、同じ操作の繰り返しで止める時の、その実行。 */
  readonly limitRun: WorkerRun | null;
  readonly settled: Promise<TeamExecutionSubmission>;
  resolve(value: TeamExecutionSubmission): void;
  reject(error: Error): void;
};
/** 動いている 1 件。担当は同時に 1 件しか動かないので、担当の ID で持つ。 */
type WorkerRun = {
  readonly teamId: string;
  readonly workerId: string;
  /** 直接の依頼では `null`。 */
  readonly executionId: string | null;
  readonly budget: TeamExecutionBudgetScope;
  readonly repeats: TeamRepeatGuard;
  runningTools: number;
  /** これが入った後は、次の道具を始めない。動いている道具が終わったら止める。 */
  stopReason: TeamLimitStopReason | null;
  /** 道具を断った。担当が「終わった」と言っても、途中の仕事として続きを残す。 */
  refused: boolean;
  stopping: boolean;
  /** 止まり終わる前に、利用者が Team の合計を上げた。止まった後、続きを自動で始める。 */
  continues: boolean;
};
export type WorkerActivityEvent =
  | { type: 'accepted'; at: string }
  | { type: 'heartbeat'; at: string }
  /** The live CLI has been silent since this time; `null` once it speaks again. */
  | { type: 'quiet'; sinceMs: number | null }
  | { type: 'activity'; phase: string; label: string; at: string }
  | { type: 'outputDelta'; text: string }
  | { type: 'reasoningPresence'; active: boolean }
  | { type: 'fileChange'; changes: { path: string; kind: 'add' | 'update' | 'delete' }[] }
  /** What this `execute` call really used so far; see `WorkerObservedUsage`. Not progress. */
  | { type: 'usage'; toolCalls: number; providerUsage?: NormalizedProviderUsage }
  | { type: 'completed' }
  | { type: 'failed'; error: string }
  | { type: 'canceled'; reason: string };

export type TeamRuntimeConversationItem = Readonly<{
  direction: 'received' | 'sent';
  role: string;
  content: string;
}>;

export type WorkerRuntimeControlErrorCode =
  | 'heartbeat_timeout'
  | 'idle_timeout'
  | 'hard_timeout'
  | 'runtime_failure'
  | 'user_canceled'
  | 'stop_unconfirmed';

/** 担当を続きから再開できない理由。画面にも Leader にも、この文をそのまま出す。 */
export class TeamResumeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamResumeRefusedError';
  }
}

/** 上限に届いたか、同じ操作を繰り返した担当が、次の道具を始めようとした。 */
export class TeamLimitToolRefusedError extends Error {
  constructor(reason: TeamLimitStopReason) {
    super(
      reason === 'repeated_operation'
        ? '同じ操作を繰り返しているため、この操作は行いませんでした。ここまでの変更は残っています。続きは、利用者が画面で「続ける」を押した後に始まります。'
        : '使う量の上限に達したため、この操作は行いませんでした。ここまでの変更は残っています。続きは、利用者が上限を上げた後に始まります。',
    );
    this.name = 'TeamLimitToolRefusedError';
  }
}

const STOP_WAITING_MESSAGES = {
  integration:
    '終わった担当の変更を取り込んでいる途中です。残りの作業は取り消したので、新しい作業は始まりません。少し待ってから、もう一度止めてください。',
  unconfirmed:
    '担当に止まるよう伝えましたが、止まったことをまだ確かめられません。残りの作業は取り消したので、新しい作業は始まりません。少し待ってから、もう一度止めてください。',
  record:
    '担当は止めました。先に始めた操作が終わるのを待っているため、表示が変わるまで少しかかります。もう一度止める必要はありません。',
} as const;

/** 停止が、待つ時間の中で終わらなかった。画面にこの文をそのまま出す。 */
export class TeamStopWaitingError extends Error {
  constructor(readonly reason: keyof typeof STOP_WAITING_MESSAGES) {
    super(STOP_WAITING_MESSAGES[reason]);
    this.name = 'TeamStopWaitingError';
  }
}

/** 止めた担当や、「全部止める」を押した時に動いていた返事が、その後に新しい作業を始めようとした。 */
export class TeamWorkStoppedError extends Error {
  constructor() {
    super(
      '利用者が止めたため、この返事の間は新しい作業を始められません。止めたことを伝えて終えてください。',
    );
    this.name = 'TeamWorkStoppedError';
  }
}

export class WorkerRuntimeControlError extends Error {
  constructor(
    readonly code: WorkerRuntimeControlErrorCode,
    message: string,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    super(message, options);
    this.name = 'WorkerRuntimeControlError';
  }
}

/**
 * Main could not confirm that a Worker runtime process tree exited: either the Turn that just
 * ended, or an earlier Turn of the same Worker that a new execution would otherwise run beside.
 */
export class WorkerRuntimeExitUnconfirmedError extends Error {
  /**
   * What the Turn itself failed with before its exit went unconfirmed (issue #548), so that
   * failure's diagnostic is still recorded. Undefined when the Turn completed or never ran.
   */
  readonly originalError: unknown;
  /**
   * The new execution was refused before it started anything, and every unconfirmed Turn that
   * blocked it ran for another execution, so nothing of this execution can still be using its
   * worktree. False when a blocking Turn may belong to this same execution (a steer reuses it).
   */
  readonly startRefused: boolean;

  constructor(
    message: string,
    options?: Readonly<{ cause?: unknown; originalError?: unknown; startRefused?: boolean }>,
  ) {
    super(message, options);
    this.name = 'WorkerRuntimeExitUnconfirmedError';
    this.originalError = options?.originalError;
    this.startRefused = options?.startRefused === true;
  }
}

export class WorkerRuntimeFailureError extends Error {
  /** `false` when the runtime observed a side effect, so the execution must not run again. */
  readonly safeToRetry?: boolean;

  constructor(
    readonly publicError: PublicError,
    readonly runtimeKind: 'claude' | 'codex' | 'grok',
    readonly runtimeTurnId: string,
    readonly failureDiagnostic: RuntimeFailureDiagnostic | undefined,
  ) {
    super(publicError.userMessage);
    this.name = 'WorkerRuntimeFailureError';
  }
}

/**
 * Main's egress gate refused to send a Worker's prompt to its Provider (issue #841). It carries the
 * gate's reason codes only — the policy reason and the secret scan's reason codes — and never the
 * withheld bytes, so a parked step can say why it stopped without disclosing what it held back.
 */
export class WorkerEgressDeniedError extends Error {
  constructor(
    /** `provider` is an official-API Worker, whose gate gives the same verdict (issue #849). */
    readonly runtimeKind: 'claude' | 'codex' | 'grok' | 'provider',
    readonly policyReason: string | null,
    readonly disclosureReasons: readonly string[],
  ) {
    super(
      `${runtimeKind === 'provider' ? 'Provider' : `${runtimeKind} Team`} Worker egress was denied: ${
        disclosureReasons.length > 0
          ? `送信前の秘密情報検査が送信を止めました（検出: ${disclosureReasons.join(', ')}）`
          : `送信の許可が得られませんでした（${policyReason ?? 'unknown'}）`
      }`,
    );
    this.name = 'WorkerEgressDeniedError';
  }

  /** What a diagnostic records: `secret_scan:<code>` for each scan reason, else the policy's. */
  get diagnosticCodes(): string {
    return this.disclosureReasons.length > 0
      ? this.disclosureReasons.map((code) => `secret_scan:${code}`).join(',')
      : `policy:${this.policyReason ?? 'unknown'}`;
  }
}

export class TeamIntegrationResumeRequiredError extends Error {
  constructor(
    message: string,
    /** Labelled paths Git reported as conflicting, when a cherry-pick conflicted (issue #852). */
    readonly conflictedFiles: readonly string[] = [],
    /** Labels of the other repositories already integrated before the conflict (partial apply). */
    readonly integratedRepositories: readonly string[] = [],
  ) {
    super(message);
    this.name = 'TeamIntegrationResumeRequiredError';
  }
}

export interface TeamWorkerRuntime {
  start(worker: AgentRecord): Promise<{ pid?: number | null }>;
  execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    /**
     * `content` in the texts it was joined from, when there are several. Values are masked in each
     * by itself: one in an earlier step's report must not take the request along.
     */
    contentParts?: readonly string[];
    accessMode?: TeamExecutionAccess;
    executionId?: string;
    workspacePath?: string | null;
    workspaceSet?: RuntimeWorkspaceSet;
    priorConversation?: readonly TeamRuntimeConversationItem[];
    /**
     * The task's done criteria (issue #550). A runtime asks the Worker to report each one and
     * returns that report as `completion.criteria`; Main passes them on every dispatch, and a
     * completion without the report cannot complete a task that has criteria.
     */
    doneCriteria?: readonly string[];
    onEvent?: (event: WorkerActivityEvent) => void;
    /**
     * Main calls it when one of this execution's managed tool calls starts waiting on the user's
     * Approval Card, and calls what it returns once that wait ends (issue #573). The runtime hands
     * it to Main's managed tool session for the execution; it never reaches the model.
     */
    onApprovalWait?: ApprovalWaitObserver;
    signal?: AbortSignal;
  }): Promise<WorkerRuntimeResult>;
  stop(agentId: string): Promise<void>;
  /**
   * Whether a Turn this Worker ran for `executionId` may still be running: its process-tree exit is
   * still awaited or was not confirmed (issue #544). Main keeps that execution's worktree until it
   * is not. The answer is this process's knowledge only; a runtime without Turns omits it.
   */
  hasUnsettledTurn?(agentId: string, executionId: string): boolean;
  /**
   * Whether any Turn this Worker ran, for whatever it ran, may still be running (issue #1269): a
   * failed Team is not re-formed while one of its Workers' processes may still go on. The same
   * process-local knowledge as `hasUnsettledTurn`; a runtime without Turns omits it.
   */
  hasUnsettledWorker?(agentId: string): boolean;
}

const E2E_HOLD_TEAM_WORKER_FLAG = 'SPRINT_CODER_E2E_HOLD_TEAM_WORKER_AFTER_FIRST_EVENT';

/**
 * E2E 専用のフック。`DeterministicTeamWorkerRuntime`（シミュレーション runtime）限定で、実
 * runtime 経路や packaged 動作には一切関与しない。`'1'` は全 Worker を、それ以外の値は同じ
 * role の Worker だけを保留する。Graph Mission の1工程だけを実行中のまま止め、そこでアプリを
 * 再起動する E2E がこの値を使う。
 */
function e2eTeamWorkerHeld(role: string): boolean {
  const flag = process.env[E2E_HOLD_TEAM_WORKER_FLAG];
  return flag !== undefined && flag !== '' && (flag === '1' || flag === role);
}

/**
 * E2E 専用、`DeterministicTeamWorkerRuntime` 限定。`MockRuntimeAdapter` のチャット保留
 * （`waitForMockStreamRelease`）と同型の100msポーリングだが、abort は「完了扱い」ではなく
 * 失敗として伝える必要があるため reject する。フラグが下りれば通常どおり完了する。
 */
function waitForE2ETeamWorkerRelease(
  role: string,
  signal?: AbortSignal,
  heartbeat?: () => void,
): Promise<void> {
  if (!e2eTeamWorkerHeld(role)) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error('Worker execution stopped'));
  return new Promise<void>((resolve, reject) => {
    let lastHeartbeatAt = Date.now();
    const settle = (finish: () => void): void => {
      clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = (): void => settle(() => reject(new Error('Worker execution stopped')));
    const timer = setInterval(() => {
      if (!e2eTeamWorkerHeld(role)) settle(resolve);
      else if (Date.now() - lastHeartbeatAt >= 15_000) {
        // Holding fixture completion models a live Worker, not a lost runtime. Heartbeats do not
        // claim semantic progress: the existing idle/hard watchdogs and abort still apply.
        lastHeartbeatAt = Date.now();
        heartbeat?.();
      }
    }, 100);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class DeterministicTeamWorkerRuntime implements TeamWorkerRuntime {
  private readonly pids = new Map<string, number>();

  async start(_worker: AgentRecord): Promise<{ pid: null }> {
    return { pid: null };
  }

  async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    accessMode?: TeamExecutionAccess;
    executionId?: string;
    workspacePath?: string | null;
    workspaceSet?: RuntimeWorkspaceSet;
    priorConversation?: readonly TeamRuntimeConversationItem[];
    doneCriteria?: readonly string[];
    onEvent?: (event: WorkerActivityEvent) => void;
    signal?: AbortSignal;
  }): Promise<WorkerRuntimeResult> {
    input.onEvent?.({ type: 'accepted', at: new Date().toISOString() });
    input.onEvent?.({
      type: 'activity',
      phase: 'executing',
      label: '依頼を処理中',
      at: new Date().toISOString(),
    });
    // E2E 専用、DeterministicTeamWorkerRuntime 限定の保留点。フラグが立っていない通常運転では
    // 即座に解決するので、製品の挙動は変わらない。
    await waitForE2ETeamWorkerRelease(input.worker.role, input.signal, () =>
      input.onEvent?.({ type: 'heartbeat', at: new Date().toISOString() }),
    );
    const summary = `${input.worker.role}が依頼「${input.content}」を完了しました。`;
    const result = {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status: 'succeeded',
        summary,
        artifacts: [],
        verification: [{ name: 'worker-runtime', outcome: 'pass' }],
        risks: [],
        // The simulation does every task it is given, so it reports every criterion done.
        criteria: allCriteriaDone(input.doneCriteria, summary),
      },
      usage: {
        costCents: 0,
        tokens: Math.max(1, Math.ceil(input.content.length / 4)),
        timeMs: 1,
        toolCalls: 0,
      },
      simulated: true as const,
    };
    input.onEvent?.({ type: 'completed' });
    return result;
  }

  registerProcess(agentId: string, pid: number): void {
    this.pids.set(agentId, pid);
  }

  async stop(agentId: string): Promise<void> {
    const pid = this.pids.get(agentId);
    if (pid === undefined) return;
    this.pids.delete(agentId);
    await killProcessTree(pid);
  }
}

type Publish = (taskId: string, detail: TeamDetail) => void;

const leafWorkerCeiling = Object.freeze({
  entries: Object.freeze([]),
  maxWorkerDepth: 0,
  maxConcurrentWorkers: 0,
});
const WORKER_HEARTBEAT_TIMEOUT_MS = 60_000;
const WORKER_IDLE_TIMEOUT_MS = 15 * 60_000;
/** A Worker in one of these is no longer at work, and its desktop-control mark is not shown. */
const DESKTOP_MARK_ENDED_STATES: ReadonlySet<string> = new Set(['done', 'failed', 'stopped']);
/**
 * The shortest gap between two Team publishes caused by Worker progress (issue #863). Every
 * publish carries the whole Team detail, so one publish per streamed line flooded the screen with
 * thousands of snapshots in a 32-Worker Team and left it minutes behind. Progress is sent at most
 * once per interval per Team, always ending on the latest state; state changes are never delayed.
 */
export const TEAM_PROGRESS_PUBLISH_INTERVAL_MS = 250;

/** A direct message a Worker is running. */
type DirectOwner = {
  taskId: string;
  messageId: string;
  cancelled: boolean;
  canceled: Promise<void>;
  cancel: () => void;
  settled: boolean;
  finishCancelled: () => void;
  /** Set while a timed-out message waits for its CLI's exit before it is recorded as failed. */
  settleAfterExit?: () => Promise<void>;
};

export class TeamCoordinator {
  /** Moved by every stop, so a hire that waited outside the queue can tell it was overtaken. */
  private readonly hireRevisions = new Map<string, number>();
  /** The last Workspace refusal of a writing Worker per Task (issue #1241). */
  private readonly workspaceRefusals = new Map<
    string,
    Readonly<{ error: TeamWorkspaceRepositoryError; at: string }>
  >();
  private readonly graphWorkspaceResumeDigests = new Map<string, string>();
  private readonly graphIntegrationWorkers = new Set<string>();
  private readonly graphScheduledExecutions = new Set<string>();
  private readonly graphWaitReasons = new Map<
    string,
    'dependencies' | 'resources' | 'write-conflicts' | 'owner-active'
  >();
  private readonly directQueues = new Map<string, Promise<unknown>>();
  private readonly directOwners = new Map<string, DirectOwner>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly executionInterruptions = new Map<string, ExecutionInterruptionControl>();
  /**
   * 終わった担当の変更を取り込み直している作業と、その順番を待つ作業（重なりの数）。状態は再開待ちのままなので、
   * 停止はこれで見分ける。
   */
  private readonly resumingIntegrations = new Map<string, number>();
  /** 止めている最中の Team と担当（重なりの数）。どちらかに当たる作業は、止め終わるまで始めない。 */
  private readonly stopping = new Map<string, number>();
  /** 「全部止める」の記録が済むまでの待ち。後から来た新しい作業は、この後に並ぶ。 */
  private readonly teamStops = new Map<string, Promise<unknown>>();
  /**
   * 利用者が止めた、いちばん新しい Turn。Task の ID には、止めた Leader の Turn が入り、その返事はもう
   * 新しい作業を始められない。Team の ID には、「全部止める」を押した時の Turn だけが入り、その Turn が
   * 動いている間は、担当も始められない。Leader だけの停止は、動いている担当を止めないため。
   */
  private readonly stoppedTurns = new Map<string, string>();
  /**
   * The files a runtime reported changing before `dispatchWithRetry` threw, keyed by the error it
   * threw, so the failure report still lists what the Worker committed (issue #575).
   */
  private readonly dispatchFailureChangedFiles = new WeakMap<Error, readonly string[]>();
  /** `<executionId>:<repositoryOrdinal>:<reason>` keys already reported by `reportReclaimKept`. */
  private readonly reclaimKeptReasonsReported = new Set<string>();
  /**
   * The latest check of each retained worktree's recorded integration, by its isolation worktree
   * id (`isolationWorktreeId`, issue #579). The retained worktree list records every check it
   * makes, and the Team detail reads the latest one (checking one it lacks in the background), so
   * the Worker card says what the list says without asking Git on every Team update. `seq` orders
   * checks by when they started.
   */
  private readonly retainedWorktreeIntegrations = new Map<
    string,
    { integratedHead: string; integration: 'confirmed' | 'unconfirmed'; seq: number }
  >();
  /** Keys of the checks the Team detail started that have not finished yet. */
  private readonly retainedWorktreeIntegrationChecks = new Set<string>();
  private retainedWorktreeIntegrationSeq = 0;
  private readonly transientWorkerActivity = new Map<
    string,
    { liveOutput: string; reasoningActive: boolean; quietSinceMs: number | null }
  >();
  /** Per Worker: the newest work-log steps, loaded from persistence once and then kept current as
   * steps are recorded, so a summary never queries the log on every progress publish. */
  private readonly workerActivityLogs = new Map<string, WorkerActivityEntry[]>();
  /** Per Team: when it was last published, and the pending progress publish, if any (#863). */
  /** 依存のある Team で、最後に見た「始められる仕事」の並び。 */
  private readonly readyDependencies = new Map<string, string>();
  private readonly progressPublishes = new Map<
    string,
    { lastPublishedAt: number; pending: ReturnType<typeof setTimeout> | null }
  >();
  private readonly runningUsage = new Set<TeamAttemptUsageRecorder>();
  private readonly workerRuns = new Map<string, WorkerRun>();
  private readonly workerWatches = new Map<string, TeamWorkerWatch>();
  private teamInbox: TeamInbox | null = null;
  /** 待ち行列を 1 回見る間だけ使い回す答え。 */
  private readonly fullTeams = new Map<string, TeamLimitHold>();
  private readonly executionScheduler: TeamExecutionScheduler;
  private readonly integrationScheduler: TeamIntegrationScheduler;

  constructor(
    private readonly persistence: PersistenceClient,
    private readonly runtime: TeamWorkerRuntime = new DeterministicTeamWorkerRuntime(),
    private readonly publish: Publish = () => undefined,
    private readonly now: () => Date = () => new Date(),
    /** Ends a Worker step after this long. Absent, a step runs for as long as its runtime lives. */
    private readonly deliveryTimeoutMs?: number | undefined,
    executionScheduler?: TeamExecutionScheduler,
    private readonly validateModelSelection?: (
      selection: ModelSelection,
      taskId: string,
    ) => Promise<void> | void,
    private readonly resolveTeamBlueprint?: (
      taskId: string,
    ) => Omit<TeamBlueprintBindingRecord, 'teamId' | 'boundAt'> | null,
    private readonly worktreeManager?: WorkerWorktreeManager,
    private readonly verifyWorkspace?: (taskId: string) => Promise<void>,
    integrationScheduler?: TeamIntegrationScheduler,
    private readonly diagnostic?: (event: TeamDiagnosticEvent) => void,
    /** What a workspace-write Worker's managed tools cannot do (Issue #542); null = no limit known. */
    readonly workspaceWriteLimits: WorkspaceWriteLimits | null = null,
  ) {
    this.integrationScheduler = integrationScheduler ?? new TeamIntegrationScheduler();
    if (executionScheduler !== undefined) this.executionScheduler = executionScheduler;
    else {
      const admission = new ConnectionAdmissionController(() => this.now().getTime());
      for (const connection of this.persistence.listProviderConnections())
        admission.configure(connection);
      // Read on every admission pass, so Settings > Team applies to the next execution.
      this.executionScheduler = new TeamExecutionScheduler(
        () => this.persistence.getTeamMaxConcurrentExecutions(),
        admission,
      );
    }
    // A Team's policy is read the same way, so a change applies to work already queued.
    this.executionScheduler.readTeamLimitsFrom(
      (teamId) => this.persistence.getTeam(teamId).policy.maxConcurrentExecutions,
    );
    this.executionScheduler.holdWhile(
      (job) => this.isStopping(job.teamId, job.workerId) || this.teamLimitHold(job.teamId) !== null,
    );
  }

  /** Keeps what the running Workers used so far, for a quit that does not wait for them to end. */
  saveRunningUsage(): void {
    for (const recorder of this.runningUsage) recorder.save();
    for (const { budget } of this.workerRuns.values()) budget.save();
  }

  private liveUsage(teamId: string): ReadonlyMap<string, TeamLimitAmounts> {
    const live = new Map<string, TeamLimitAmounts>();
    for (const run of this.workerRuns.values()) {
      const used = run.teamId === teamId ? run.budget.live() : null;
      if (used !== null) live.set(run.budget.purpose, used);
    }
    return live;
  }

  private limitView(teamId: string): TeamLimitView {
    return new TeamLimitView(this.persistence.getTeamLimitRecord(teamId), this.liveUsage(teamId));
  }

  /** Team の合計の上限のために、新しい作業を始められないか。順番待ちは、失敗にせず待たせる。 */
  private teamLimitHold(teamId: string): TeamLimitHold {
    const known = this.fullTeams.get(teamId);
    if (known !== undefined) return known;
    let hold: TeamLimitHold = null;
    try {
      hold =
        this.limitView(teamId).reached(null) !== null
          ? 'reached'
          : this.persistence.legacyTeamBudgetHold(teamId);
    } catch {
      // 読めない Team のために、ほかの Team の順番待ちまで止めない。始める時に、もう一度確かめる。
    }
    if (this.fullTeams.size === 0) queueMicrotask(() => this.fullTeams.clear());
    this.fullTeams.set(teamId, hold);
    return hold;
  }

  /** 利用者が変えるまで、新しい作業を始められないか。 */
  private isTeamLimitReached(teamId: string): boolean {
    return this.teamLimitHold(teamId) === 'reached';
  }

  /** 待ち行列の外で動いていた直接の依頼が、予約を返した。その分を待っていた作業を始める。 */
  private directBudgetFreed(teamId: string): void {
    this.fullTeams.delete(teamId);
    this.executionScheduler.notifyReadinessChanged();
  }

  /** 担当が量を使うたびに見る。Team の合計に届いた時は、動いている全員が止まる。 */
  private checkLimits(teamId: string): void {
    try {
      const view = this.limitView(teamId);
      if (!view.enforced) return;
      for (const run of this.workerRuns.values()) {
        if (run.teamId !== teamId) continue;
        run.stopReason ??= limitStopReason(view, run.budget.purpose);
        this.stopAtLimit(run);
      }
    } catch (error) {
      // 確かめられない時も担当は止めない。次の知らせで、もう一度見る。
      secureLogger.warn('Team limits could not be checked', {
        teamId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * 上限が変わった後。まだ止めていない担当は、上限に余裕があればそのまま続ける。道具を断った担当は
   * 仕事を切り上げ始めているので、止めて続きから始める。
   */
  private limitsChanged(teamId: string): void {
    const view = this.limitView(teamId);
    for (const run of this.workerRuns.values())
      if (
        run.teamId === teamId &&
        !run.stopping &&
        !run.refused &&
        run.stopReason !== 'repeated_operation'
      ) {
        run.stopReason = view.enforced ? limitStopReason(view, run.budget.purpose) : null;
        run.continues = false;
      }
    this.fullTeams.delete(teamId);
    this.executionScheduler.notifyLimitChanged();
  }

  /** Team の合計の上限で止まり始めていて、まだ止まり終わっていない作業。 */
  private runsEndingAtTeamLimit(teamId: string): WorkerRun[] {
    const runs = new Set(this.workerRuns.values());
    // 担当が終わってから作業が片付くまでの間は、中断の記録だけが残っている。
    for (const { kind, limitRun } of this.executionInterruptions.values())
      if (kind === 'limit' && limitRun !== null) runs.add(limitRun);
    return [...runs].filter(
      (run) =>
        run.teamId === teamId &&
        run.executionId !== null &&
        (run.stopping || run.refused) &&
        !run.continues &&
        parseTeamLimitStopReason(run.stopReason)?.scope === 'team',
    );
  }

  /** 動いている道具を途中で切らずに、担当を止める。利用者の停止と、始まっている中断には割り込まない。 */
  private stopAtLimit(run: WorkerRun): void {
    if (run.stopReason === null || run.stopping || run.runningTools > 0) return;
    run.stopping = true;
    // 担当からの知らせの途中で呼ばれるので、その処理が終わってから止める。
    void Promise.resolve()
      .then(async () => {
        if (this.workerRuns.get(run.workerId) !== run) return;
        if (run.executionId === null) return this.runtime.stop(run.workerId);
        await this.interruptRunningExecution(
          this.persistence.getTeamExecution(run.executionId),
          'limit',
          null,
        );
      })
      .catch(() => {
        // 止まったことを確かめられない。次の知らせでもう一度止め、終わった時は再開待ちにする。
        run.stopping = false;
      });
  }

  /** 担当と Leader の間の連絡の上限と、道具の返事に添えて届ける所。 */
  get inbox(): TeamInbox {
    return (this.teamInbox ??= new TeamInbox(this.persistence));
  }

  /** 実行ごとの見張り。見込みの超過か長い無反応で、担当に 1 回だけ声をかける。 */
  private startWatch(
    taskId: string,
    teamId: string,
    executionId: string | undefined,
  ): TeamWorkerWatch | null {
    if (executionId === undefined) return null;
    this.persistence.teamMail.restartWatch(executionId);
    const state = this.persistence.teamMail.watchState(executionId);
    const safely = (action: () => void) => () => {
      try {
        action();
      } catch (error) {
        // 見張れなくても、担当の実行は続ける。
        secureLogger.warn('Team watch could not run', {
          executionId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    };
    return new TeamWorkerWatch({
      estimated: state.estimated,
      nudged: state.nudged,
      isAwaitingAnswer: () => {
        try {
          const { assigneeAgentId } = this.persistence.getTeamExecution(executionId);
          const { leaderAgentId } = this.persistence.getTeam(teamId);
          // ほかの担当への質問では誰も起きないので、そちらは無反応に数え続ける。
          return this.persistence.teamMail
            .openQuestions(teamId)
            .some(
              (question) =>
                question.sourceAgentId === assigneeAgentId &&
                question.targetAgentId === leaderAgentId,
            );
        } catch {
          return false;
        }
      },
      isOverdue: () => {
        try {
          return this.persistence.teamMail.watchState(executionId).overdue;
        } catch {
          // 閉じた後などで読めない時は、次の確認に任せる。
          return false;
        }
      },
      nudge: safely(() => this.nudgeWorker(taskId, teamId, executionId)),
      escalate: safely(() => {
        if (this.persistence.teamMail.markStalled(executionId, this.isoNow()))
          this.emit(taskId, teamId);
      }),
      resumed: safely(() => {
        if (this.persistence.teamMail.clearStalled(executionId)) this.emit(taskId, teamId);
      }),
    });
  }

  /** 知らせるだけの連絡を置く。担当の実行は中断せず、次に道具を使った時に届く。 */
  private nudgeWorker(taskId: string, teamId: string, executionId: string): void {
    if (!this.persistence.teamMail.markNudged(executionId, this.isoNow())) return;
    const { assigneeAgentId } = this.persistence.getTeamExecution(executionId);
    const message = this.persistence.createTeamMessage({
      teamId,
      sourceAgentId: this.persistence.getTeam(teamId).leaderAgentId,
      targetAgentId: assigneeAgentId,
      content: TEAM_NUDGE_CONTENT,
    });
    this.persistence.teamMail.annotate(message.id, { kind: 'nudge', origin: 'app' });
    this.acknowledgeDirectMessage(message.id);
    this.emit(taskId, teamId);
  }

  private acknowledgeDirectMessage(messageId: string): void {
    const now = this.isoNow();
    this.persistence.createTeamDelivery({ messageId, now });
    this.persistence.transitionTeamMessageState(messageId, 'dispatching');
    this.persistence.transitionTeamDelivery({ messageId, to: 'dispatched', now });
    this.persistence.transitionTeamMessageState(messageId, 'delivered');
    this.persistence.transitionTeamDelivery({ messageId, to: 'acked', now });
  }

  /**
   * 担当の道具を 1 回動かす。上限に届いた担当の道具は始めず、動いている間に届いたら、終わってから止める。
   * ほかの担当の報告を待つだけの道具は、終わるのを待たない。`call` は、同じ操作の繰り返しを見るため。
   */
  async runWorkerTool<T>(
    workerId: string,
    action: () => Promise<T>,
    call?: WorkerToolCall,
  ): Promise<T> {
    // 道具を動かしている間（配下を待つ間も）は、止まりに数えない。
    const resume = this.workerWatches.get(workerId)?.pause();
    try {
      return await this.runLimitedTool(workerId, action, call);
    } finally {
      resume?.();
    }
  }

  private async runLimitedTool<T>(
    workerId: string,
    action: () => Promise<T>,
    call?: WorkerToolCall,
  ): Promise<T> {
    const run = this.workerRuns.get(workerId);
    if (run === undefined) return action();
    if (run.stopReason !== null) {
      run.refused = true;
      this.stopAtLimit(run);
      throw new TeamLimitToolRefusedError(run.stopReason);
    }
    if (call !== undefined && waitsForTeam(call)) {
      run.repeats.observe(call, null);
      return action();
    }
    run.runningTools += 1;
    let outcome: unknown;
    try {
      const result = await action();
      outcome = result;
      return result;
    } catch (error) {
      outcome = error;
      throw error;
    } finally {
      if (call !== undefined && run.repeats.observe(call, outcome))
        run.stopReason ??= 'repeated_operation';
      run.runningTools -= 1;
      this.stopAtLimit(run);
    }
  }

  /** Settings > Team changed the app-wide limit: a higher one may admit queued work now. */
  notifyConcurrencyLimitChanged(): void {
    this.executionScheduler.notifyLimitChanged();
  }

  /** Free-form messages admitted per Team in the trailing window (Issue #854: reports and
   * assignments are not counted here). In memory: a restart starts a fresh window. */
  private readonly messageRateWindows = new Map<string, number[]>();

  private assertMessageRateRoom(teamId: string): void {
    const nowMs = this.now().getTime();
    const live = (this.messageRateWindows.get(teamId) ?? []).filter(
      (at) => at > nowMs - TEAM_MESSAGE_RATE_LIMIT.windowMs,
    );
    this.messageRateWindows.set(teamId, live);
    assertTeamMessageRate({ recentCount: live.length, ...TEAM_MESSAGE_RATE_LIMIT });
  }

  private recordMessage(teamId: string): void {
    const admitted = this.messageRateWindows.get(teamId) ?? [];
    admitted.push(this.now().getTime());
    this.messageRateWindows.set(teamId, admitted);
  }

  private pinnedBlueprint(taskId: string, teamId: string): TeamBlueprintBindingRecord | null {
    const existing = this.persistence.getTeamBlueprint(teamId);
    const candidate = this.resolveTeamBlueprint?.(taskId) ?? null;
    if (
      existing !== null &&
      candidate !== null &&
      existing.selection.ref.digest !== candidate.selection.ref.digest
    )
      throw new Error(
        'このタスクのTeamには別のBlueprint revisionが固定されています。新規タスクを作成してください',
      );
    if (existing !== null) return existing;
    if (candidate === null) return null;
    return this.persistence.bindTeamBlueprint({ teamId, ...candidate });
  }

  private assertBlueprintHire(
    binding: TeamBlueprintBindingRecord,
    snapshot: TeamSnapshot,
    requester: AgentRecord,
    input: TeamHireWorkerInput,
    childManagerPolicy: ManagerHirePolicy | null,
  ): void {
    const roleKey = input.blueprintRoleKey;
    if (roleKey === undefined) throw new Error('Team Blueprint適用中はblueprintRoleKeyが必要です');
    const role = binding.blueprint.roles.find(({ key }) => key === roleKey);
    if (role === undefined) throw new Error(`Blueprintに定義されていないRoleです: ${roleKey}`);
    if (
      snapshot.agents.some(
        (agent) =>
          agent.blueprintRoleKey === roleKey &&
          agent.state !== 'stopped' &&
          // An ended Team's done and failed Workers become history once a hire re-forms it.
          (!['completed', 'failed'].includes(snapshot.team.state) ||
            !['done', 'failed'].includes(agent.state)),
      )
    )
      throw new Error(`Blueprint Roleはすでに採用済みです: ${roleKey}`);
    const requesterRoleKey = requester.kind === 'leader' ? 'leader' : requester.blueprintRoleKey;
    if (role.parentKey !== requesterRoleKey)
      throw new Error(`Blueprint Role ${roleKey}の親は${role.parentKey}である必要があります`);
    if (input.role.trim() !== role.title.trim())
      throw new Error(`Role名はBlueprint定義の「${role.title}」と一致する必要があります`);
    if (role.modelRequirements !== undefined) {
      if (input.modelSelection === undefined)
        throw new Error(`Blueprint Role ${roleKey}はモデル能力要件を持つためモデル選択が必要です`);
      const preferred = role.modelRequirements.preferredProviders;
      if (
        preferred !== undefined &&
        preferred.length > 0 &&
        (input.modelSelection.requestedProvider === null ||
          !preferred.includes(input.modelSelection.requestedProvider))
      )
        throw new Error(
          `Blueprint Role ${roleKey}はProvider ${preferred.join(', ')}のいずれかを必要とします`,
        );
    }
    if (role.canDelegate !== (childManagerPolicy !== null))
      throw new Error(
        role.canDelegate
          ? 'このBlueprint RoleはManager Policyが必要です'
          : 'このBlueprint Roleは再委譲できません',
      );
  }

  private blueprintReady(binding: TeamBlueprintBindingRecord, snapshot: TeamSnapshot): boolean {
    const hired = new Set(
      snapshot.agents
        .filter(({ state }) => state !== 'stopped')
        .map(({ blueprintRoleKey }) => blueprintRoleKey)
        .filter((value): value is string => value !== null),
    );
    return binding.blueprint.roles.every(({ key, required }) => !required || hired.has(key));
  }

  private handleWorkerActivity(
    taskId: string,
    teamId: string,
    workerId: string,
    teamTaskId: string,
    event: Exclude<WorkerActivityEvent, { type: 'usage' }>,
  ): void {
    const terminal =
      event.type === 'completed' || event.type === 'failed' || event.type === 'canceled';
    const now = this.isoNow();
    if (event.type === 'heartbeat') return;
    if (
      event.type !== 'outputDelta' &&
      event.type !== 'reasoningPresence' &&
      event.type !== 'quiet'
    )
      this.diagnostic?.({
        event: `team.worker.${event.type}`,
        taskId,
        teamId,
        workerId,
        status: terminal ? event.type : 'running',
      });
    const transient = this.transientWorkerActivity.get(workerId) ?? {
      liveOutput: '',
      reasoningActive: false,
      quietSinceMs: null,
    };
    transient.quietSinceMs = event.type === 'quiet' ? event.sinceMs : null;
    if (event.type === 'outputDelta')
      transient.liveOutput = `${transient.liveOutput}${event.text}`.slice(-20_000);
    if (event.type === 'reasoningPresence') transient.reasoningActive = event.active;
    if (terminal) this.transientWorkerActivity.delete(workerId);
    else this.transientWorkerActivity.set(workerId, transient);

    if (event.type === 'accepted') {
      this.persistence.transitionTeamTask(teamTaskId, 'running', now);
      this.persistence.setWorkerCurrentActivity(workerId, '依頼を受理', now);
    }
    if (event.type === 'activity')
      this.persistence.setWorkerCurrentActivity(workerId, event.label, now);
    if (event.type === 'fileChange')
      this.persistence.setWorkerCurrentActivity(
        workerId,
        `ファイル変更 ${event.changes.length}件`,
        now,
      );
    // Silence is shown, never recorded: it is not progress and not a step of the work log.
    if (
      event.type === 'outputDelta' ||
      event.type === 'reasoningPresence' ||
      event.type === 'quiet'
    ) {
      this.emitProgress(taskId, teamId);
      return;
    }
    this.persistence.recordTeamActivity({
      teamTaskId,
      agentId: workerId,
      type: event.type,
      payload: event,
      now,
    });
    const logEntry = workerActivityEntry(event.type, event, now);
    const cachedLog = this.workerActivityLogs.get(workerId);
    if (logEntry !== null && cachedLog !== undefined) {
      cachedLog.push(logEntry);
      if (cachedLog.length > WORKER_ACTIVITY_LOG_LIMIT) cachedLog.shift();
    }
    // A finished, failed or canceled Worker is a state change and goes out at once; the rest is
    // progress (issue #863).
    if (terminal) this.emit(taskId, teamId);
    else this.emitProgress(taskId, teamId);
  }

  get(taskId: string): TeamDetail | null {
    const team = this.persistence.getTeamByTask(taskId);
    return team === null ? null : this.detail(team.id);
  }

  /**
   * The Leader marked a Worker of the Task for desktop control (`markDesktopControlWorker`), which
   * may also have dropped the marks of Workers no longer at work: publishes the Team, so the Team
   * view shows each Worker's cursor color now. Nothing is published while the cursors are off, when
   * no Worker carries a mark.
   */
  notifyDesktopControlMarked(taskId: string): void {
    if (!desktopControlTeamCursors()) return;
    try {
      const team = this.persistence.getTeamByTask(taskId);
      if (team !== null) this.emit(taskId, team.id);
    } catch {
      // Best effort: the next publish of the Team carries the mark anyway.
    }
  }

  /**
   * When each Worker of the Task's Team was stopped, from every `worker_stopped` in the Team's
   * activity log (issue #586). The whole log is read, because the Team detail carries only its
   * latest activities. A Worker Main stopped while recovering from a restart has no such record.
   */
  listWorkerStops(taskId: string): readonly { agentId: string; stoppedAt: string }[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return [];
    const stops: { agentId: string; stoppedAt: string }[] = [];
    for (let afterSeq = 0; ;) {
      const page = this.persistence.listTeamV2Activity(team.id, afterSeq, ACTIVITY_REPLAY_PAGE);
      for (const { type, subjectAgentId, recordedAt } of page)
        if (type === 'worker_stopped' && subjectAgentId !== null)
          stops.push({ agentId: subjectAgentId, stoppedAt: recordedAt });
      if (page.length < ACTIVITY_REPLAY_PAGE) return stops;
      afterSeq = page.at(-1)!.seq;
    }
  }

  /**
   * その Task の今の Access preset（issue #551）。team_assign_task/team_assign_mission の割り当て
   * 結果に、workspace-write を頼んだときの書き込みの確認のされ方を添えるために読む。Task が存在
   * しない呼び出し（未知の taskId）では undefined を返し、呼び出し側はその部分を書かない。
   */
  taskAccessPreset(taskId: string): AccessPreset | undefined {
    try {
      return this.persistence.getPermissionPolicy(taskId).preset;
    } catch {
      return undefined;
    }
  }

  /** Each guarded read holds the integration fence only while it reads, never during approval. */
  async readTeamResult<T>(
    request: TeamResultReadRequest,
    read: (source: TeamResultReadSource) => Promise<T>,
  ): Promise<T> {
    request.signal?.throwIfAborted();
    const initial = await this.teamResultReadSource(request);
    return this.integrationScheduler.runExclusive(
      [initial.mutationKey, teamRepositoryMutationKey(initial.repositoryPath)],
      async () => {
        request.signal?.throwIfAborted();
        const source = await this.teamResultReadSource(request);
        if (JSON.stringify(source) !== JSON.stringify(initial))
          throw new Error('Team result source changed while waiting for integration');
        const root = source.workspace.roots.find(({ rootId }) => rootId === source.rootId)!;
        const binding = await workspaceMutationBinding(root.path);
        if (
          binding.canonicalPath !== root.path ||
          binding.rootIdentityDigest !== source.rootIdentityDigest ||
          binding.workspaceKey !== source.mutationKey ||
          (await fsRealpath(source.repositoryPath)) !== source.repositoryPath ||
          (await this.worktreeManager?.headContains(
            source.repositoryPath,
            source.integratedHead,
          )) !== true
        )
          throw new Error('Team result root or integrated HEAD is no longer available');
        request.signal?.throwIfAborted();
        this.teamResultReadAuthority(request);
        const result = await read(source);
        request.signal?.throwIfAborted();
        if (JSON.stringify(await this.teamResultReadSource(request)) !== JSON.stringify(source))
          throw new Error('Team result authority changed during the read');
        this.teamResultReadAuthority(request);
        request.signal?.throwIfAborted();
        return result;
      },
    );
  }

  private teamResultReadAuthority(request: TeamResultReadRequest) {
    const team = this.persistence.getTeamByTask(request.taskId);
    if (team === null || team.state !== 'active')
      throw new Error('Team result requires an active Team');
    const caller = this.persistence.getTeamExecution(request.callerExecutionId);
    const target = this.persistence.getTeamExecution(request.targetExecutionId);
    const agents = this.persistence.getTeamSnapshot(team.id).agents;
    const manager = agents.find(({ id }) => id === request.callerAgentId);
    if (
      caller.teamId !== team.id ||
      caller.assigneeAgentId !== request.callerAgentId ||
      caller.state !== 'running' ||
      this.executionScheduler.isCancellationRequested(caller.id) ||
      manager?.taskId !== request.taskId ||
      manager.kind !== 'worker' ||
      !manager.canDelegate ||
      ['stopped', 'done', 'failed'].includes(manager.state) ||
      target.teamId !== team.id ||
      target.state !== 'completed' ||
      target.id === caller.id ||
      target.assigneeAgentId === manager.id
    )
      throw new Error('Team result requires a running Manager and a completed descendant');
    let ancestor = agents.find(({ id }) => id === target.assigneeAgentId);
    const seen = new Set<string>();
    while (
      ancestor !== undefined &&
      ancestor.parentAgentId !== manager.id &&
      !seen.has(ancestor.id)
    ) {
      seen.add(ancestor.id);
      ancestor = agents.find(({ id }) => id === ancestor?.parentAgentId);
    }
    if (ancestor?.parentAgentId !== manager.id)
      throw new Error('Team result is outside the Manager subtree');

    return { team, caller, target };
  }

  private async teamResultReadSource(
    request: TeamResultReadRequest,
  ): Promise<TeamResultReadSource> {
    const { team, caller, target } = this.teamResultReadAuthority(request);
    const workspace = this.persistence.readTurnWorkspaceSetForTask(
      request.taskId,
      request.parentTurnId,
    );
    const rootId = request.rootId ?? workspace?.primaryRootId;
    const root = workspace?.roots.find((candidate) => candidate.rootId === rootId);
    const binding = this.persistence
      .getTurnWorkspaceMutationBindings(request.parentTurnId)
      .get(rootId ?? '');
    const current = this.persistence.getEffectiveWorkspaceSet(request.taskId);
    const currentBinding = this.persistence
      .getEffectiveWorkspaceMutationBindings(request.taskId)
      .get(rootId ?? '');
    if (
      workspace === null ||
      root === undefined ||
      binding === undefined ||
      !current.roots.some(
        (candidate) => candidate.rootId === root.rootId && candidate.path === root.path,
      ) ||
      currentBinding?.rootIdentityDigest !== binding.rootIdentityDigest ||
      currentBinding.workspaceKey !== binding.workspaceKey
    )
      throw new Error('Team result requires the sealed central workspace root');

    const canonicalRoot = await fsRealpath(root.path);
    const callerIsolation = this.persistence.getTeamExecutionIsolation(caller.id);
    if (
      callerIsolation !== null &&
      !callerIsolation.roots.some(
        (candidate) =>
          candidate.rootId === root.rootId &&
          candidate.sourcePath === canonicalRoot &&
          candidate.identity === binding.rootIdentityDigest &&
          candidate.mutationKey === binding.workspaceKey,
      )
    )
      throw new Error('Manager central workspace ceiling changed');

    const isolation = this.persistence.getTeamExecutionIsolation(target.id);
    let repository:
      | {
          repoPath: string;
          workerHead: string | null;
          integratedHead: string | null;
          changedFiles: readonly string[];
        }
      | undefined;
    if (isolation !== null) {
      const targetRoot = isolation.roots.find((candidate) => candidate.rootId === root.rootId);
      if (
        targetRoot?.sourcePath !== canonicalRoot ||
        targetRoot.identity !== binding.rootIdentityDigest ||
        targetRoot.mutationKey !== binding.workspaceKey
      )
        throw new Error('Team result root is outside the sealed workspace');
      repository = isolation.repositories.find(
        ({ ordinal }) => ordinal === targetRoot.repositoryOrdinal,
      );
    } else {
      const legacy = this.persistence.getTeamMissionWorktree(target.id);
      const mission = this.persistence.getTeamMissionForExecution(target.id);
      if (
        legacy === null ||
        mission === null ||
        mission.teamId !== team.id ||
        legacy.agentId !== target.assigneeAgentId
      )
        throw new Error('Team result has no sealed integration');
      // Old Missions may lack a snapshot. Reading must never create one from today's roots.
      const missionTurn = `${mission.mode === 'graph' ? 'graph-mission' : 'team-mission'}:${mission.id}`;
      const sealed = this.persistence.readTurnWorkspaceSetForTask(request.taskId, missionTurn);
      if (
        !sealed?.roots.some(
          (candidate) => candidate.rootId === root.rootId && candidate.path === root.path,
        ) ||
        this.persistence.getTurnWorkspaceRootIdentities(missionTurn).get(root.rootId) !==
          binding.rootIdentityDigest
      )
        throw new Error('Legacy Team result has no matching sealed root');
      repository = legacy;
    }
    if (repository?.workerHead == null || repository.integratedHead === null)
      throw new Error('Team result has not been integrated');
    // Legacy records may name a workspace subdirectory; integration serializes on the Git root.
    const repositoryPath = await this.worktreeManager?.resolveRepositoryPath(repository.repoPath);
    if (
      repositoryPath === undefined ||
      !isPathInsideOrSame(repositoryPath, canonicalRoot) ||
      (isolation !== null && repositoryPath !== repository.repoPath)
    )
      throw new Error('Team result repository binding changed');
    const roots = workspace.roots.map((value) =>
      Object.freeze({ ...value, ...(value.rootId === root.rootId ? { path: canonicalRoot } : {}) }),
    );
    Object.freeze(roots);
    return Object.freeze({
      workspace: Object.freeze({ ...workspace, roots }),
      rootId: root.rootId,
      rootIdentityDigest: binding.rootIdentityDigest,
      mutationKey: binding.workspaceKey,
      repositoryPath,
      changedFiles: Object.freeze([...repository.changedFiles]),
      executionId: target.id,
      integratedHead: repository.integratedHead,
    });
  }

  /** Authority-scoped status for Manager/Worker runtimes. A caller may inspect itself, its
   * ancestor chain, and (for Managers) its own subtree; sibling branches and their messages,
   * instructions, activities, and budgets stay hidden. */
  getForAgent(taskId: string, requesterAgentId: string): TeamDetail | null {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return null;
    const snapshot = this.persistence.getTeamSnapshot(team.id);
    const requester = snapshot.agents.find(({ id }) => id === requesterAgentId);
    if (requester === undefined) throw new Error('Requesting Agent not found in Team');
    const visibleAgentIds = new Set([requester.id]);

    let ancestor = requester;
    while (ancestor.parentAgentId !== null) {
      const parent = snapshot.agents.find(({ id }) => id === ancestor.parentAgentId);
      if (parent === undefined) break;
      visibleAgentIds.add(parent.id);
      ancestor = parent;
    }
    if (requester.canDelegate) {
      const subtreeAgentIds = new Set([requester.id]);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const agent of snapshot.agents) {
          if (
            agent.parentAgentId !== null &&
            subtreeAgentIds.has(agent.parentAgentId) &&
            !subtreeAgentIds.has(agent.id)
          ) {
            subtreeAgentIds.add(agent.id);
            expanded = true;
          }
        }
      }
      for (const agentId of subtreeAgentIds) visibleAgentIds.add(agentId);
    }

    const detail = this.detail(team.id);
    return teamDetailSchema.parse({
      ...detail,
      workers: detail.workers.filter(({ id }) => visibleAgentIds.has(id)),
      messages: detail.messages.filter(
        ({ sourceAgentId, targetAgentId }) =>
          visibleAgentIds.has(sourceAgentId) && visibleAgentIds.has(targetAgentId),
      ),
      executions: detail.executions.filter(
        ({ assigneeAgentId, createdByAgentId }) =>
          visibleAgentIds.has(assigneeAgentId) && visibleAgentIds.has(createdByAgentId),
      ),
      activities: detail.activities.filter(
        ({ actorAgentId, subjectAgentId }) =>
          (actorAgentId === null || visibleAgentIds.has(actorAgentId)) &&
          (subjectAgentId === null || visibleAgentIds.has(subjectAgentId)),
      ),
      budgets: [],
      limits: undefined,
    });
  }

  /**
   * 「上げて続ける」。利用者の画面の操作だけが呼ぶ。上限を 1 つの DB 処理で上げてから、止まった作業を
   * いつもの再開と同じ道で続ける。再開できなくても、上限は上がったまま、作業は再開待ちで残る。
   */
  async continuePastLimit(input: TeamContinuePastLimitInput): Promise<TeamDetail> {
    const { taskId, executionId, expectedRevision, instruction } = input;
    if (executionId === null && instruction !== undefined)
      throw new TeamResumeRefusedError('指示を変えられるのは、作業 1 件を続ける時だけです。');
    const { teamId, stopped } = await this.enqueue(taskId, async () => {
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null) throw new Error('Team not found for Task');
      const view = this.limitView(team.id);
      const stops = this.persistence.listTeamExecutions(team.id).filter((execution) => {
        const stop = this.persistence.getTeamLimitStop(execution, view);
        return executionId === null
          ? stop?.scope === 'team'
          : stop?.scope === 'work' && execution.id === executionId;
      });
      if (executionId !== null) {
        const [execution] = stops;
        if (execution === undefined)
          throw new TeamResumeRefusedError('この作業は、もう上限で止まっていません。');
        const blocked = this.continueBlockedReason(execution, 'work');
        if (blocked !== null) throw new TeamResumeRefusedError(blocked);
        if (
          instruction !== undefined &&
          this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph'
        )
          throw new TeamResumeRefusedError(
            '計画の工程の指示は、計画の画面で変えてください。ここでは、そのまま続けることができます。',
          );
      } else if (view.rule === 1) throw new TeamResumeRefusedError(BUDGET_EXCEEDED_MESSAGE);
      this.persistence.raiseTeamLimit({
        teamId: team.id,
        executionId,
        expectedRevision,
        instruction,
        live: this.liveUsage(team.id),
        now: this.isoNow(),
      });
      this.limitsChanged(team.id);
      if (executionId === null)
        for (const run of this.runsEndingAtTeamLimit(team.id)) run.continues = true;
      this.emit(taskId, team.id);
      return { teamId: team.id, stopped: stops };
    });
    for (const execution of stopped)
      if (executionId === null) await this.tryResumeStoppedExecution(taskId, execution);
      else await this.resumeStoppedExecution(taskId, execution);
    return this.detail(teamId);
  }

  /** Team では、1 件が続けられなくても、ほかの作業は続ける。理由はその担当に出す。 */
  private async tryResumeStoppedExecution(
    taskId: string,
    execution: TeamExecutionRecord,
  ): Promise<boolean> {
    try {
      await this.resumeStoppedExecution(taskId, execution);
      return true;
    } catch (error) {
      if (this.isEnded(execution.id)) return true;
      this.persistence.setWorkerCurrentActivity(
        execution.assigneeAgentId,
        error instanceof TeamResumeRefusedError ? error.message : RESUME_NOT_STARTED_MESSAGE,
        this.isoNow(),
      );
      this.emit(taskId, execution.teamId);
      return false;
    }
  }

  /**
   * 上限で止まり終わった。止まる前に利用者が上限を上げていれば、報告せずに続ける。その間に利用者が
   * 止めた作業は、もう再開待ちではないので動かない。
   */
  private limitStopSettled(
    taskId: string,
    execution: TeamExecutionRecord,
    attemptId: string,
    run: WorkerRun | null,
  ): void {
    const report = () => this.reportLimitStop(execution, attemptId, run?.stopReason ?? null);
    if (run?.continues !== true) return report();
    void (async () => {
      while (this.executionScheduler.snapshot().activeExecutionIds.includes(execution.id))
        await wait(ORPHANED_RUN_CHECK_MS, undefined, { ref: false });
      if (!(await this.tryResumeStoppedExecution(taskId, execution))) report();
    })().catch((error: unknown) =>
      secureLogger.warn('Work stopped at a raised Team limit was not continued', {
        teamId: execution.teamId,
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
  }

  private async resumeStoppedExecution(
    taskId: string,
    execution: TeamExecutionRecord,
  ): Promise<void> {
    const mission = this.persistence.getTeamMissionForExecution(execution.id);
    if (mission === null) {
      await this.resumeExecution(taskId, execution.id);
      return;
    }
    if (mission.mode !== 'graph') {
      await this.resumeMission(taskId, mission.id);
      return;
    }
    const step = this.persistence
      .getGraphTeamMission(mission.id)
      ?.steps.find((candidate) => candidate.executionId === execution.id);
    if (step === undefined) throw new Error('Graph step does not belong to Task');
    const worktree = this.persistence.getTeamMissionWorktree(execution.id);
    const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
    if (worktree?.state === 'quarantined' || isolation?.phase === 'quarantined')
      throw new TeamResumeRefusedError(GRAPH_REVIEW_BEFORE_RESUME_MESSAGE);
    // 上限で止めたのはアプリなので、残った変更の確かめは画面に求めず、ここで取った印と照らす。
    const preserved = worktree ?? isolation;
    const review =
      preserved === null
        ? undefined
        : await this.reviewGraphPreservedWorkspace(taskId, mission.id, step.key);
    await this.resumeGraphStep(taskId, mission.id, step.key, review?.digest, true);
  }

  /** 上限で止まった作業を、今は続けられない理由。 */
  private continueBlockedReason(
    execution: TeamExecutionRecord,
    scope: TeamLimitScope,
  ): string | null {
    const { id, teamId, assigneeAgentId } = execution;
    // 1 件だけを上げても始められない。上限だけが上がらないように、先に断る。
    if (scope === 'work' && this.isTeamLimitReached(teamId)) return TEAM_LIMIT_FIRST_MESSAGE;
    if (this.isStopping(teamId, assigneeAgentId)) return '担当を止めている途中です。';
    if (
      this.runtime.hasUnsettledTurn?.(assigneeAgentId, id) === true ||
      this.runtime.hasUnsettledWorker?.(assigneeAgentId) === true
    )
      return WORKER_EXIT_UNKNOWN_MESSAGE;
    // グラフの工程は、隔離中でも計画の画面で確かめて再開できる。ここでは、そのための上限だけを上げる。
    if (
      this.persistence.getTeamExecutionIsolation(id)?.phase === 'quarantined' &&
      this.persistence.getTeamMissionForExecution(id)?.mode !== 'graph'
    )
      return ISOLATION_QUARANTINED_MESSAGE;
    return null;
  }

  /** 「ここで終える」。利用者の取り消しと同じで、変更は残った作業場所の一覧に残る。 */
  async endAtLimit(taskId: string, executionId: string): Promise<TeamDetail> {
    const team = this.persistence.getTeamByTask(taskId);
    const execution = this.persistence.getTeamExecution(executionId);
    if (team === null || execution.teamId !== team.id)
      throw new Error('Execution does not belong to Task Team');
    if (this.persistence.getTeamLimitStop(execution, this.limitView(team.id)) === null)
      throw new TeamResumeRefusedError('この作業は、もう上限で止まっていません。');
    this.silenceDependencyWaiters(team.id, [executionId]);
    await this.cancelExecution(taskId, executionId);
    return this.detail(team.id);
  }

  /** 前の数え方の Team を、使った量で止める形に切り替える。利用者の画面の操作だけが呼ぶ。 */
  async switchLimitRule(input: TeamSwitchLimitRuleInput): Promise<TeamDetail> {
    return this.enqueue(input.taskId, async () => {
      const team = this.persistence.getTeamByTask(input.taskId);
      if (team === null) throw new Error('Team not found for Task');
      this.persistence.switchTeamLimitRule({
        teamId: team.id,
        expectedRevision: input.expectedRevision,
        live: this.liveUsage(team.id),
        now: this.isoNow(),
      });
      this.limitsChanged(team.id);
      this.emit(input.taskId, team.id);
      return this.detail(team.id);
    });
  }

  async updatePolicy(input: TeamPolicyUpdateInput): Promise<TeamDetail> {
    return this.enqueue(input.taskId, async () => {
      const team = this.persistence.getTeamByTask(input.taskId);
      if (team === null) throw new Error('Team not found for Task');
      if (this.persistence.getTeamBlueprint(team.id) !== null)
        throw new Error('Team Skillの固定Policyが適用中のため個別Policyを変更できません');
      this.persistence.updateTeamPolicy(team.id, input.policy, input.expectedRevision, {
        count: input.countPastUsage === true,
        live: this.liveUsage(team.id),
      });
      // A raised concurrency limit may start queued Workers now; a lowered one holds new starts.
      this.limitsChanged(team.id);
      const detail = this.detail(team.id);
      this.publish(input.taskId, detail);
      return detail;
    });
  }

  /** Read-only replay for the team_wait_reports Leader tool. Normal Agent chat must never satisfy
   * a report wait: v2 reports are tied to a terminal execution/attempt, while the legacy path is
   * accepted only when its payload validates as a WorkerCompletion. */
  listWorkerReports(
    taskId: string,
    afterSeq: number,
    targetAgentId?: string,
  ): readonly TeamMessageSummary[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return [];
    const snapshot = this.persistence.getTeamSnapshot(team.id);
    const target =
      targetAgentId === undefined
        ? snapshot.agents.find(({ kind }) => kind === 'leader')
        : snapshot.agents.find(({ id }) => id === targetAgentId);
    if (target === undefined) return [];
    return snapshot.messages
      .filter(
        (message) =>
          message.targetAgentId === target.id &&
          message.seq > afterSeq &&
          this.isTerminalWorkerReport(message),
      )
      .sort((left, right) => left.seq - right.seq)
      .map((message) => this.messageSummaryFromSnapshot(snapshot, message.id));
  }

  listAgentMessages(
    taskId: string,
    requesterAgentId: string,
    afterSeq: number,
  ): readonly TeamMessageSummary[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return [];
    const snapshot = this.persistence.getTeamSnapshot(team.id);
    if (!snapshot.agents.some(({ id }) => id === requesterAgentId))
      throw new Error('Requesting Agent not found in Team');
    return snapshot.messages
      .filter((message) => message.targetAgentId === requesterAgentId && message.seq > afterSeq)
      .sort((left, right) => left.seq - right.seq)
      .map((message) => this.messageSummaryFromSnapshot(snapshot, message.id));
  }

  /** Team の今の最大の番号（報告と出来事）。`team_get_status` が何まで見せたかを覚えるため。 */
  latestTeamSeqs(taskId: string): { messageSeq: number; activitySeq: number } {
    return this.persistence.getLatestTeamSeqs(taskId);
  }

  latestTeamMessageSeq(taskId: string): number {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return 0;
    return this.persistence
      .getTeamSnapshot(team.id)
      .messages.reduce((latest, message) => Math.max(latest, message.seq), 0);
  }

  async sendAgentMessageAs(
    taskId: string,
    requesterAgentId: string,
    targetAgentId: string,
    content: string,
    options: { kind?: TeamMessageKind; replyTo?: string } = {},
  ): Promise<TeamMessageSummary> {
    // Stop owns the Task queue while awaiting runtime unwinding. A canceled direct
    // runtime must not wait behind that stop to finish its last message callback.
    const direct = this.directOwners.get(requesterAgentId);
    if (direct?.cancelled) throw new Error('Worker direct dispatch canceled');
    const routed = this.enqueue(taskId, async () => {
      if (direct?.cancelled) throw new Error('Worker direct dispatch canceled');
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null || team.state !== 'active') throw new Error('Team must be active');
      const snapshot = this.persistence.getTeamSnapshot(team.id);
      if (!snapshot.agents.some(({ id }) => id === requesterAgentId))
        throw new Error('Requesting Agent not found in Team');
      if (!snapshot.agents.some(({ id }) => id === targetAgentId))
        throw new Error('Target Agent not found in Team');
      this.assertMessageRateRoom(team.id);
      const kind = options.kind ?? 'note';
      const source = snapshot.agents.find(({ id }) => id === requesterAgentId)!;
      const target = snapshot.agents.find(({ id }) => id === targetAgentId)!;
      this.inbox.assertSendable({
        source,
        target,
        content,
        kind,
        replyToId: options.replyTo,
        now: this.now(),
      });
      const message = this.persistence.createTeamMessage({
        teamId: team.id,
        sourceAgentId: requesterAgentId,
        targetAgentId,
        content,
      });
      this.persistence.teamMail.annotate(message.id, { kind, replyToId: options.replyTo });
      this.recordMessage(team.id);
      this.acknowledgeDirectMessage(message.id);
      this.diagnostic?.({
        event: 'team.message.routed',
        taskId,
        teamId: team.id,
        status: 'delivered',
        result: 'acked',
      });
      this.emit(taskId, team.id);
      return this.messageSummaryFromSnapshot(this.persistence.getTeamSnapshot(team.id), message.id);
    });
    return direct === undefined
      ? routed
      : Promise.race([
          routed,
          direct.canceled.then(() => {
            throw new Error('Worker direct dispatch canceled');
          }),
        ]);
  }

  async hireWorker(
    input: TeamHireWorkerInput & { continueFrom?: string },
    childManagerPolicy: ManagerHirePolicy | null = null,
    admission?: { delayMs: number; signal?: AbortSignal },
    contextOwner?: TeamContextOwner,
  ): Promise<WorkerSummary> {
    return this.hireWorkerWithAuthority(input, null, childManagerPolicy, admission, contextOwner);
  }

  async hireWorkerAs(
    input: TeamHireWorkerInput & { continueFrom?: string },
    requesterAgentId: string,
    childManagerPolicy: ManagerHirePolicy | null = null,
    admission?: { delayMs: number; signal?: AbortSignal },
  ): Promise<WorkerSummary> {
    return this.hireWorkerWithAuthority(input, requesterAgentId, childManagerPolicy, admission);
  }

  private async hireWorkerWithAuthority(
    input: TeamHireWorkerInput & { continueFrom?: string },
    requesterAgentId: string | null,
    childManagerPolicy: ManagerHirePolicy | null,
    admission?: { delayMs: number; signal?: AbortSignal },
    contextOwner?: TeamContextOwner,
  ): Promise<WorkerSummary> {
    // A Worker that writes can only work when its assignment's Workspace check passes. Refuse before
    // anything is created — no Team, no idle Worker — with a reason the Leader can pass on (issue
    // #1241). A read-only Worker never needs a worktree, so it is hired as before, matching
    // assignment, which checks only workspace-write work. Without Worker worktree support there is
    // no Workspace check to share (Main always has it); assignment refuses as before.
    //
    // The check runs Git outside the Team's queue, so a stop is never held behind it. A stop that
    // lands while it runs must still win: the hire notes the Task's hire revision first and, once in
    // the queue, refuses if a stop (Stop all, the Leader's Turn stopped, the Task archived) moved it.
    const revision = this.hireRevision(input.taskId);
    const assertRequester = this.requesterGuard(input.taskId, requesterAgentId, contextOwner);
    const requireCurrentHire = () => {
      admission?.signal?.throwIfAborted();
      if (this.hireRevision(input.taskId) !== revision) throw new TeamHireRevokedError();
      assertRequester();
    };
    if (admission !== undefined && admission.delayMs > 0)
      await wait(admission.delayMs, undefined, { signal: admission.signal });
    requireCurrentHire();
    if (input.writeCapable && this.worktreeManager !== undefined)
      await this.requireWorkspaceWriteReady(input.taskId).catch((error: unknown) => {
        if (error instanceof TeamWorkspaceRepositoryError)
          this.workspaceRefusals.set(input.taskId, { error, at: new Date().toISOString() });
        throw error;
      });
    return this.enqueueNewWork(input.taskId, requireCurrentHire, async () => {
      let team = this.persistence.getTeamByTask(input.taskId);
      if (team === null) {
        team = this.persistence.promoteTaskToTeam(input.taskId);
        this.diagnostic?.({
          event: 'team.created',
          taskId: input.taskId,
          teamId: team.id,
          status: team.state,
        });
      }
      const before = this.persistence.getTeamSnapshot(team.id);
      const effectiveRequesterId = requesterAgentId ?? team.leaderAgentId;
      const requester = before.agents.find(({ id }) => id === effectiveRequesterId);
      if (requester === undefined) throw new Error('Hiring Agent not found in Team');
      if (['done', 'failed', 'stopped'].includes(requester.state))
        throw new Error('A terminal Agent cannot hire child Agents');
      if (
        requester.canDelegate &&
        requester.managerPolicy !== null &&
        requester.managerPolicy.maxDelegationDepth <= requester.depth
      )
        throw new TeamDelegationError(
          'manager_delegation_limit',
          'This legacy Manager record has no remaining delegation depth; re-hire the Manager with maxDelegationLevels',
          {
            requesterDepth: requester.depth,
            maxDelegationDepth: requester.managerPolicy.maxDelegationDepth,
            requiresRehire: true,
          },
        );
      if (requesterAgentId !== null)
        assertDelegationAllowed({
          requester,
          requestedChildCanDelegate: childManagerPolicy !== null,
          directChildCount: before.agents.filter(
            ({ parentAgentId }) => parentAgentId === requester.id,
          ).length,
          teamPolicy: team.policy,
        });
      const blueprint = this.pinnedBlueprint(input.taskId, team.id);
      if (blueprint !== null) {
        this.assertBlueprintHire(blueprint, before, requester, input, childManagerPolicy);
        team = this.persistence.getTeam(team.id);
      }
      if (input.modelSelection !== undefined) {
        await this.validateModelSelection?.(input.modelSelection, input.taskId);
        // Stop revokes hires immediately, even while they hold the Team queue for model validation.
        requireCurrentHire();
      }
      if (team.state === 'draft') team = this.persistence.transitionTeamState(team.id, 'forming');
      if (!['forming', 'active', 'paused', 'completed', 'failed'].includes(team.state))
        throw new Error('Team does not accept new workers');
      if (team.state === 'failed') this.assertFailedTeamRehireable(team.id, null);

      const childDepth = requester.depth + 1;
      let persistedManagerPolicy: ManagerPolicy | null = null;
      if (childManagerPolicy !== null) {
        if (
          !Number.isSafeInteger(childManagerPolicy.maxDelegationLevels) ||
          childManagerPolicy.maxDelegationLevels < 1
        )
          throw new Error('Manager maxDelegationLevels must be a positive integer');
        if (
          childManagerPolicy.maxDirectChildren !== null &&
          (!Number.isSafeInteger(childManagerPolicy.maxDirectChildren) ||
            childManagerPolicy.maxDirectChildren < 1)
        )
          throw new Error('Manager maxDirectChildren must be null or a positive integer');
        const requestedMaxDepth = childDepth + childManagerPolicy.maxDelegationLevels;
        const requesterMaxDepth =
          requester.managerPolicy?.maxDelegationDepth ?? team.policy.maxAgentDepth;
        if (requestedMaxDepth > team.policy.maxAgentDepth)
          throw new TeamDelegationError(
            'team_depth_limit',
            `Requested Manager delegation reaches depth ${requestedMaxDepth}, beyond Team limit ${team.policy.maxAgentDepth}`,
            {
              requesterDepth: requester.depth,
              requestedManagerDepth: childDepth,
              requestedMaxDepth,
              maxAgentDepth: team.policy.maxAgentDepth,
            },
          );
        if (requestedMaxDepth > requesterMaxDepth)
          throw new TeamDelegationError(
            'manager_delegation_limit',
            `Requested Manager delegation reaches depth ${requestedMaxDepth}, beyond parent Manager limit ${requesterMaxDepth}`,
            {
              requesterDepth: requester.depth,
              requestedManagerDepth: childDepth,
              requestedMaxDepth,
              maxDelegationDepth: requesterMaxDepth,
            },
          );
        persistedManagerPolicy = {
          maxDirectChildren: childManagerPolicy.maxDirectChildren,
          maxDelegationDepth: requestedMaxDepth,
          allowManagerChildren: childManagerPolicy.allowManagerChildren,
        };
      }
      const childCeiling =
        persistedManagerPolicy === null
          ? leafWorkerCeiling
          : Object.freeze({
              entries: Object.freeze([]),
              maxWorkerDepth: persistedManagerPolicy.maxDelegationDepth - childDepth,
              maxConcurrentWorkers:
                persistedManagerPolicy.maxDirectChildren ?? team.policy.maxConcurrentExecutions,
            });
      const objective =
        input.continueFrom === undefined
          ? input.objective
          : this.continuedObjective(team.id, requesterAgentId, input.continueFrom, input.objective);
      const worker = this.persistence.registerTeamWorker({
        teamId: team.id,
        role: input.role,
        objective,
        contextInheritancePolicy: input.contextInheritancePolicy,
        parentCapabilityCeiling: childCeiling,
        writeCapable: input.writeCapable,
        ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        ...(input.modelSelectionReason === undefined
          ? {}
          : { modelSelectionReason: input.modelSelectionReason }),
        parentAgentId: requester.id,
        canDelegate: persistedManagerPolicy !== null,
        managerPolicy: persistedManagerPolicy,
        ...(input.blueprintRoleKey === undefined
          ? {}
          : { blueprintRoleKey: input.blueprintRoleKey }),
      });
      if (input.continueFrom !== undefined)
        this.persistence.recordTeamContinuation(worker.id, input.continueFrom);
      let reservations: readonly TeamBudgetReservationRecord[] = [];
      try {
        reservations = this.persistence.reserveTeamBudget({
          teamId: team.id,
          entries: [
            { scope: 'global', kind: 'spawnSlots', amount: 1 },
            { scope: 'team', kind: 'spawnSlots', amount: 1 },
          ],
          purpose: `worker-spawn:${worker.id}`,
          now: this.isoNow(),
        });
        let current = this.persistence.transitionWorkerState(worker.id, 'spawning');
        await this.runtime.start(current);
        // Do not reopen the completed run until the replacement runtime is known to be usable.
        // Re-forming atomically archives old terminal Workers so UI counts, Blueprint roles, and
        // required-Worker checks only see this new run.
        // A failed Team re-forms the same way, once its failed run left nothing unsettled (issue
        // #1269); a refusal here stops the runtime just started and leaves the Team failed.
        const latestBeforeReady = this.persistence.getTeam(team.id);
        if (latestBeforeReady.state === 'completed')
          team = this.persistence.reformEndedTeam(team.id, worker.id);
        else if (latestBeforeReady.state === 'failed')
          try {
            this.assertFailedTeamRehireable(team.id, worker.id);
            team = this.persistence.reformEndedTeam(team.id, worker.id);
          } catch (error) {
            await this.runtime.stop(worker.id).catch(() => undefined);
            throw error;
          }
        current = this.persistence.transitionWorkerState(worker.id, 'ready');
        this.diagnostic?.({
          event: 'team.worker.ready',
          taskId: input.taskId,
          teamId: team.id,
          workerId: worker.id,
          status: 'ready',
        });
        this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
        // spawnSlots is a concurrency lease, not cumulative usage. Keeping it committed after
        // startup permanently exhausts the global pool across otherwise completed Teams.
        this.persistence.releaseTeamBudget({
          reservationIds: reservations.map(({ id }) => id),
          now: this.isoNow(),
        });
        const latestTeam = this.persistence.getTeam(team.id);
        if (
          // 休止（`paused`）は、続きの無い Team をアプリの再起動が止めた状態。「全部止める」は Team を
          // 終わらせ、途中の雇用も取り消すので、ここで動き出すのは止めていない Team だけ。
          latestTeam.state === 'paused' ||
          (latestTeam.state === 'forming' &&
            (blueprint === null ||
              this.blueprintReady(blueprint, this.persistence.getTeamSnapshot(team.id))))
        )
          this.persistence.transitionTeamState(team.id, 'active');
        this.emit(input.taskId, team.id);
        return this.workerSummary(current);
      } catch (error) {
        this.releaseReservations(reservations);
        const current = this.persistence
          .getTeamSnapshot(team.id)
          .agents.find(({ id }) => id === worker.id);
        if (current !== undefined && ['invited', 'spawning'].includes(current.state))
          this.persistence.transitionWorkerState(worker.id, 'failed');
        // 準備の間に、この担当だけが先に止められていた。始めた Runtime を残さない。
        else if (current?.state === 'stopped')
          await this.runtime.stop(worker.id).catch(() => undefined);
        this.diagnostic?.({
          event: 'team.worker.failed',
          taskId: input.taskId,
          teamId: team.id,
          workerId: worker.id,
          status: 'failed',
        });
        this.emit(input.taskId, team.id);
        throw error;
      }
    });
  }

  /** 後任の目的に、前任の記録を資料として添える。渡す先への送信可否は、実行の時の関門が確かめる。 */
  private continuedObjective(
    teamId: string,
    requesterAgentId: string | null,
    fromWorkerId: string,
    objective: string,
  ): string {
    const predecessor = this.persistence
      .getTeamSnapshot(teamId)
      .agents.find(({ id, kind }) => id === fromWorkerId && kind === 'worker');
    if (
      predecessor === undefined ||
      (requesterAgentId !== null && predecessor.parentAgentId !== requesterAgentId)
    )
      throw new Error('continueFrom must name a Worker of this Team that you hired');
    if (!['done', 'failed', 'stopped'].includes(predecessor.state))
      throw new Error('continueFrom must name a Worker whose work has ended');
    const handover = teamHandover(
      { role: predecessor.role, objective: predecessor.objective ?? '' },
      this.persistence.listTeamTries(teamId).filter(({ workerId }) => workerId === fromWorkerId),
    );
    return `${objective}\n\n${handover}`;
  }

  /**
   * 同じ条件で 2 回失敗した中身の割り当てを断る。人の発言で始まった Turn では 1 度だけで、
   * アプリが自分で始めた Turn では、中身を変えるまで始めない。
   */
  private assertNotRepeatingFailure(
    taskId: string,
    teamId: string,
    candidate: Readonly<{ instruction: string; doneCriteria: readonly string[] }>,
    // まとめての割り当てで、この呼び出しの中ですでに断った鍵。同じ中身の後続も断る。
    refused: Set<string>,
  ): void {
    const repeated = repeatedFailureFor(
      this.persistence.listTeamTries(teamId),
      this.persistence.listTeamContinuations(teamId),
      candidate,
    );
    if (repeated === null) return;
    const turnId = this.persistence.getActiveTurnId(taskId);
    const automatic = turnId !== null && this.persistence.isAutoStartedTurn(taskId, turnId);
    if (
      this.persistence.claimTeamRepeatRefusal(teamId, repeated.key) ||
      automatic ||
      refused.has(repeated.key)
    ) {
      refused.add(repeated.key);
      throw new TeamRepeatedFailureError(repeated);
    }
  }

  async sendToWorker(
    input: TeamSendMessageInput,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamMessageSummary> {
    return this.executeLegacyTask(
      { ...input, doneCriteria: ['Workerが依頼に対する検証可能な報告を返す'] },
      this.requesterGuard(input.taskId, null, contextOwner),
    );
  }

  async assignTask(
    input: TeamSendMessageInput & {
      doneCriteria: readonly string[];
      accessMode?: TeamExecutionAccess;
      expectedMinutes?: number;
      dependsOn?: readonly TeamDependencyInput[];
      reviewOfExecutionId?: string;
      revisedApproach?: string;
    },
    contextOwner?: TeamContextOwner,
  ): Promise<TeamExecutionSubmission> {
    return this.assignTaskWithAuthority(input, null, contextOwner);
  }

  async assignTaskAs(
    input: TeamSendMessageInput & {
      doneCriteria: readonly string[];
      accessMode?: TeamExecutionAccess;
      expectedMinutes?: number;
      dependsOn?: readonly TeamDependencyInput[];
      exclusive?: TeamExclusiveResource;
      reviewOfExecutionId?: string;
      revisedApproach?: string;
    },
    requesterAgentId: string,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamExecutionSubmission> {
    return this.assignTaskWithAuthority(input, requesterAgentId, contextOwner);
  }

  /**
   * Many assignments in one call (issue #864). A Leader that assigns its Workers one call at a time
   * leaves the first ones finished before the last ones start. Each element gets exactly the checks
   * a single assignment gets and succeeds or fails alone, and an element that passes is scheduled
   * at once, so the Scheduler starts it while the next ones are still being admitted. The batch
   * holds the Team's queue once, in order, and checks the Workspace for writing at most once: a
   * check passed for one element holds for the rest, which follow it with no await between.
   */
  async assignTasks(
    taskId: string,
    assignments: readonly TeamTaskAssignment[],
    requesterAgentId: string | null = null,
    contextOwner?: TeamContextOwner,
  ): Promise<readonly TeamBatchAssignmentOutcome[]> {
    const assertRequester = this.requesterGuard(taskId, requesterAgentId, contextOwner);
    return this.enqueueNewWork(taskId, assertRequester, async () => {
      let writeEligibility: Promise<unknown> | undefined;
      const outcomes: TeamBatchAssignmentOutcome[] = [];
      const refusedRepeats = new Set<string>();
      // 同じ依頼の中の仕事を待つ物は、相手を先に割り当てて ID に置き換える。
      const { order, refused } = planTeamAssignmentOrder(assignments);
      for (const [index, error] of refused) outcomes[index] = { ok: false, error };
      for (const index of order) {
        const { dependsOn, ...assignment } = assignments[index]!;
        try {
          const dependencies = dependsOn?.map(
            ({ executionId, assignment: position, kind, reason }) => {
              const target = position === undefined ? undefined : outcomes[position];
              if (target?.ok === false)
                throw new TeamDependencyError(
                  `待つ相手（assignment ${String(position)}）を割り当てられませんでした。`,
                );
              return { executionId: target?.submission.executionId ?? executionId!, kind, reason };
            },
          );
          const submission = await this.admitAssignment(
            {
              ...assignment,
              ...(dependencies === undefined ? {} : { dependsOn: dependencies }),
              taskId,
            },
            requesterAgentId,
            contextOwner,
            assertRequester,
            () => (writeEligibility ??= this.requireWorkspaceWriteEligibility(taskId)),
            refusedRepeats,
          );
          outcomes[index] = { ok: true, submission };
        } catch (error) {
          outcomes[index] = { ok: false, error };
        }
      }
      return outcomes;
    });
  }

  async assignMission(
    input: TeamAssignMissionInput,
    requesterAgentId: string | null = null,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamMissionSummary> {
    const assertRequester = this.requesterGuard(input.taskId, requesterAgentId, contextOwner);
    return this.enqueueNewWork(input.taskId, assertRequester, async () => {
      const team = this.persistence.getTeamByTask(input.taskId);
      if (team === null || team.state !== 'active') throw new Error('Team must be active');
      const snapshot = this.persistence.getTeamSnapshot(team.id);
      const creator = snapshot.agents.find(
        ({ id }) => id === (requesterAgentId ?? team.leaderAgentId),
      );
      if (creator === undefined) throw new Error('Mission creator not found');
      if (requesterAgentId !== null && (!creator.canDelegate || creator.managerPolicy === null))
        throw new Error('Only a Manager may assign a Mission');
      const workerIds = new Set(input.steps.map(({ workerId }) => workerId));
      for (const workerId of workerIds) {
        const worker = snapshot.agents.find(({ id, kind }) => id === workerId && kind === 'worker');
        if (worker === undefined) throw new Error('Mission Worker not found');
        if (requesterAgentId !== null && worker.parentAgentId !== creator.id)
          throw new Error('Manager may only assign Mission steps to direct child Agents');
        if (!['ready', 'waiting'].includes(worker.state))
          throw new Error('Mission Worker is not ready');
        if (
          this.persistence
            .listTeamExecutions(team.id)
            .some(
              (execution) =>
                execution.assigneeAgentId === worker.id &&
                !['completed', 'failed', 'canceled'].includes(execution.state),
            )
        )
          throw new Error('Mission Worker already has a pending execution');
      }
      for (const step of input.steps) {
        const worker = snapshot.agents.find(({ id }) => id === step.workerId);
        if (step.access === 'workspace-write' && worker?.writeCapable !== true)
          throw new Error('workspace-write Mission step requires a write-capable Worker');
      }
      if (input.steps.some(({ access }) => access === 'workspace-write'))
        await this.requireWorkspaceWriteEligibility(input.taskId);
      assertRequester();
      const mission = this.persistence.createTeamMission({
        teamId: team.id,
        createdByAgentId: creator.id,
        objective: input.objective,
        doneCriteria: input.doneCriteria,
        steps: input.steps,
        now: this.isoNow(),
        ...(contextOwner === undefined ? {} : { contextOwner }),
      });
      this.persistence.transitionTeamMission(mission.id, 'running', this.isoNow());
      this.diagnostic?.({
        event: 'team.mission.started',
        taskId: input.taskId,
        teamId: team.id,
        missionId: mission.id,
        status: 'running',
      });
      const first = mission.steps[0];
      if (first === undefined) throw new Error('Mission has no first step');
      this.persistence.transitionTeamExecution({
        executionId: first.executionId,
        to: 'queued',
        now: this.isoNow(),
        queueReason: 'global_concurrency',
      });
      this.schedulePersistedExecution(input.taskId, first.executionId, 'initial');
      this.emit(input.taskId, team.id);
      return this.missionSummary(this.persistence.getTeamMission(mission.id));
    });
  }

  async resumeMission(
    taskId: string,
    missionId: string,
    requesterAgentId: string | null = null,
    accessCeiling: TeamExecutionAccess = 'read-only',
    contextOwner?: TeamContextOwner,
  ): Promise<TeamMissionSummary> {
    const current = this.persistence.getTeamMission(missionId);
    const currentId = current.steps.find(
      ({ ordinal }) => ordinal === current.currentStepOrdinal,
    )?.executionId;
    const guard = this.requesterGuard(taskId, requesterAgentId, contextOwner);
    return this.enqueueResume(taskId, currentId, guard, async (assertRequester) => {
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null) throw new Error('Team not found');
      const mission = this.persistence.getTeamMission(missionId);
      if (mission.teamId !== team.id) throw new Error('Mission does not belong to Task Team');
      if (mission.mode === 'graph')
        throw new Error('Graph Mission resume requires agreed graph admission');
      if (mission.state !== 'waiting_resume') throw new Error('Mission is not waiting to resume');
      if (requesterAgentId !== null && mission.createdByAgentId !== requesterAgentId)
        throw new Error('Manager may only resume a Mission it created');
      if (currentId !== undefined && (requesterAgentId !== null || contextOwner !== undefined))
        this.assertAgentMayResume(currentId);
      if (
        requesterAgentId !== null &&
        accessCeiling === 'read-only' &&
        mission.steps.some(({ access }) => access === 'workspace-write')
      )
        throw new Error('read-only execution cannot resume a workspace-write Mission');
      this.assertManagerGraphScope(
        team.id,
        requesterAgentId,
        mission.steps
          .filter(
            ({ ordinal, access }) =>
              ordinal >= mission.currentStepOrdinal && access === 'workspace-write',
          )
          .map(({ executionId }) => executionId),
      );
      const step = mission.steps.find(({ ordinal }) => ordinal === mission.currentStepOrdinal);
      if (step === undefined) throw new Error('Current Mission step not found');
      const execution = this.persistence.getTeamExecution(step.executionId);
      if (execution.state !== 'waiting_resume')
        throw new Error('Current Mission execution is not waiting to resume');
      const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
      const completion = this.persistence.getTeamExecutionIsolationCompletion(execution.id);
      if (
        isolation !== null &&
        completion !== null &&
        (isolation.phase === 'completed' ||
          isolation.phase === 'waiting_integration' ||
          (isolation.phase === 'waiting_resume' && isolation.resumeKind === 'integration'))
      ) {
        await this.verifyWorkspace?.(taskId);
        assertRequester();
        this.persistence.transitionTeamMission(mission.id, 'running', this.isoNow());
        if (this.persistence.getTeamTask(completion.teamTaskId).status === 'blocked')
          this.persistence.transitionTeamTask(completion.teamTaskId, 'running', this.isoNow());
        try {
          const finalized = ['completed', 'waiting_integration'].includes(isolation.phase)
            ? isolation
            : (
                await this.finalizeIsolation({
                  isolation,
                  agentId: completion.agentId,
                  teamTaskId: completion.teamTaskId,
                  missionId: mission.id,
                  stepOrdinal: step.ordinal,
                })
              ).isolation;
          const resumedReport = workerReportSchema.parse({
            ...completion.report,
            changedFiles: this.isolationChangedFiles(finalized),
          });
          this.persistence.saveTeamExecutionIsolationCompletion({
            ...completion,
            report: resumedReport,
            now: this.isoNow(),
          });
          const integrated =
            finalized.phase === 'completed'
              ? await this.revalidateIntegratedIsolation(finalized)
              : await this.queueIsolationIntegration(finalized);
          const checkpointResult = this.persistence.completeTeamMissionStep({
            executionId: execution.id,
            attemptId: completion.attemptId,
            teamTaskId: completion.teamTaskId,
            agentId: completion.agentId,
            report: resumedReport,
            doneEvidence: completion.doneEvidence,
            checkpoint: this.captureMissionCheckpoint(
              taskId,
              resumedReport.summary,
              this.isolationChangedFiles(integrated),
            ),
            now: this.isoNow(),
          });
          this.reportResumedIntegration(team.id, execution.id, completion.attemptId, resumedReport);
          // A cleanup it could not record keeps the completion for the startup recovery (issue #569).
          if (await this.cleanupIntegratedExecutionIsolation(integrated, completion.agentId))
            this.persistence.deleteTeamExecutionIsolationCompletion(execution.id);
          const worker = this.persistence
            .getTeamSnapshot(team.id)
            .agents.find(({ id }) => id === completion.agentId);
          if (worker?.state === 'waiting' && checkpointResult.mission.state === 'completed')
            this.persistence.transitionWorkerState(worker.id, 'done');
          if (checkpointResult.nextExecutionId !== null)
            this.schedulePersistedExecution(taskId, checkpointResult.nextExecutionId, 'initial');
          this.emit(taskId, team.id);
          return this.missionSummary(checkpointResult.mission);
        } catch (error) {
          if (this.persistence.getTeamTask(completion.teamTaskId).status === 'running')
            this.persistence.transitionTeamTask(completion.teamTaskId, 'blocked', this.isoNow());
          if (this.persistence.getTeamMission(mission.id).state === 'running')
            this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
          this.emit(taskId, team.id);
          throw error;
        }
      }
      assertNotRetiredManagedLocal(
        execution.modelSelection.connectionId,
        execution.modelSelection.requestedProvider,
      );
      this.assertConnectionCapacity(execution);
      this.assertBudgetRoom(execution);
      this.persistence.prepareTeamMissionResume({
        missionId: mission.id,
        executionId: execution.id,
        now: this.isoNow(),
      });
      this.schedulePersistedExecution(taskId, execution.id, 'manual_resume');
      this.emit(taskId, team.id);
      return this.missionSummary(this.persistence.getTeamMission(mission.id));
    });
  }

  /** Only the trusted IPC admission callback can supply a freshly confirmed plan. */
  async startGraphMission(
    taskId: string,
    prepare: () => Promise<GraphMissionCommitInput>,
  ): Promise<TeamMissionSummary> {
    return this.enqueueNewWork(taskId, this.requesterGuard(taskId, null), async () => {
      const document = this.persistence.getGraphDocument(taskId);
      if (document?.missionPlan?.steps.some((step) => step.access === 'workspace-write'))
        await this.requireWorkspaceWriteEligibility(taskId);
      await this.verifyWorkspace?.(taskId);
      const input = await prepare();
      if (input.taskId !== taskId) throw new Error('Graph admission Task mismatch');
      const mission = this.persistence.createGraphTeamMission(input);
      await this.scheduleGraphMission(taskId, mission.id);
      this.emit(taskId, mission.teamId);
      return this.missionSummary(this.persistence.getTeamMission(mission.id));
    });
  }

  /**
   * `resumeStepKey` makes this a manual, single-step resume: only that step is submitted, and only
   * from `waiting_resume`. Sweeping the siblings in would start Workers the user never asked to
   * restart — the whole point of parking an interrupted Graph Mission behind a human decision.
   * Without it this is the initial dispatch, which submits every still-`assigned` step.
   */
  private async scheduleGraphMission(
    taskId: string,
    missionId: string,
    resumeStepKey?: string,
  ): Promise<void> {
    const graph = this.persistence.getGraphTeamMission(missionId);
    if (!graph || graph.taskId !== taskId) throw new Error('Graph Mission binding mismatch');
    const team = this.persistence.getTeam(this.persistence.getTeamMission(missionId).teamId);
    const resuming = resumeStepKey !== undefined;
    const failures: unknown[] = [];
    for (const step of graph.steps) {
      if (resumeStepKey !== undefined && step.key !== resumeStepKey) continue;
      const current = this.persistence.getTeamExecution(step.executionId);
      if (
        current.state !== (resuming ? 'waiting_resume' : 'assigned') ||
        this.graphScheduledExecutions.has(current.id)
      )
        continue;
      this.graphScheduledExecutions.add(current.id);
      try {
        let footprints = await prepareGraphStepWriteFootprints(graph, step.key, () =>
          graphMissionContextFor(this.persistence, taskId),
        );
        // 確かめる間に止められた工程は始めない。
        if (this.isEnded(current.id)) throw new TeamResumeRefusedError(EXECUTION_STOPPED_MESSAGE);
        // A resumed step stays `waiting_resume` until `beginGraphAttempt` admits it, because
        // `waiting_resume -> running` is only reachable through `queued` inside that transaction.
        const execution = resuming
          ? current
          : this.persistence.queueGraphStep(missionId, step.key, step.generation, this.isoNow());
        const fields = this.connectionSchedulingFields(execution, taskId, team.id);
        const job: TeamExecutionJob = {
          executionId: execution.id,
          workerId: execution.assigneeAgentId,
          teamId: team.id,
          teamLimit: team.policy.maxConcurrentExecutions,
          ...fields,
          onConnectionWait: () => this.emit(taskId, team.id),
          onConnectionRejected: () => {
            this.graphScheduledExecutions.delete(execution.id);
            const state = this.persistence.getTeamExecution(execution.id).state;
            if (!['assigned', 'queued', 'waiting_rate_limit', 'waiting_resume'].includes(state))
              return;
            if (state !== 'waiting_resume')
              this.persistence.transitionTeamExecution({
                executionId: execution.id,
                to: 'waiting_resume',
                now: this.isoNow(),
              });
            this.reportExecutionNotStarted(execution.id, CONNECTION_CAPACITY_MESSAGE);
            this.emit(taskId, team.id);
          },
          onWorkerWaitChanged: () => this.emit(taskId, team.id),
          isReady: () => {
            const availability = this.persistence.inspectGraphResources({
              missionId,
              stepKey: step.key,
              expectedGeneration: step.generation,
              writeFootprints: footprints,
            });
            const previousReason = this.graphWaitReasons.get(execution.id);
            if (availability.available) this.graphWaitReasons.delete(execution.id);
            else this.graphWaitReasons.set(execution.id, availability.reason);
            if (previousReason !== this.graphWaitReasons.get(execution.id))
              this.emit(taskId, team.id);
            return (
              !this.graphIntegrationWorkers.has(execution.assigneeAgentId) && availability.available
            );
          },
          onReadinessError: (error) => {
            this.executionScheduler.cancelQueued(execution.id);
            this.graphScheduledExecutions.delete(execution.id);
            if (this.isEnded(execution.id)) return;
            // A resumed step is still `waiting_resume` while it waits for admission, and that is
            // already the parked state this wants to reach; re-entering it is not a legal
            // transition, so only a step that got as far as `queued` moves here.
            if (this.persistence.getTeamExecution(execution.id).state !== 'waiting_resume')
              this.persistence.transitionTeamExecution({
                executionId: execution.id,
                to: 'waiting_resume',
                now: this.isoNow(),
              });
            this.reportExecutionNotStarted(execution.id, GRAPH_NOT_STARTED_MESSAGE, error);
            this.emit(taskId, team.id);
          },
          run: async () => {
            let requeued = false;
            // `runGraphExecution` は、自分の中の失敗を自分で報告する。
            let admitted = false;
            let budget: TeamExecutionBudgetScope | null = null;
            try {
              footprints = await prepareGraphStepWriteFootprints(graph, step.key, () =>
                graphMissionContextFor(this.persistence, taskId),
              );
              // 資源を取る前に確かめる。Team の合計の上限なら、止めずに順番待ちへ戻す。
              budget = this.reserveExecutionBudget(execution);
              const acquired = this.persistence.acquireGraphResources({
                missionId,
                stepKey: step.key,
                expectedGeneration: step.generation,
                writeFootprints: footprints,
                now: this.isoNow(),
              });
              if (!acquired.acquired) {
                requeued = true;
                this.executionScheduler.requeueActive(execution.id, job);
                return;
              }
              admitted = true;
              await this.runGraphExecution(
                graph,
                step.key,
                acquired.reservation,
                budget,
                resuming ? 'manual_resume' : 'initial',
              );
            } catch (error) {
              const latest = this.persistence.getTeamExecution(execution.id);
              if (latest.state === 'queued' && this.isTeamBudgetExceeded(error)) {
                requeued = this.executionScheduler.requeueActive(execution.id, job);
                if (requeued) return;
              }
              if (latest.state === 'queued')
                this.persistence.transitionTeamExecution({
                  executionId: execution.id,
                  to: 'waiting_resume',
                  now: this.isoNow(),
                });
              if (!admitted && ['queued', 'waiting_resume'].includes(latest.state))
                this.reportExecutionNotStarted(execution.id, GRAPH_NOT_STARTED_MESSAGE, error);
              else
                this.persistence.setWorkerCurrentActivity(
                  execution.assigneeAgentId,
                  (error instanceof Error ? error.message : 'Graph admission failed').slice(
                    0,
                    2000,
                  ),
                  this.isoNow(),
                );
            } finally {
              // 始めた後は `runGraphExecution` が確定しているので、何も起きない。
              budget?.release();
              if (!requeued) {
                this.graphScheduledExecutions.delete(execution.id);
                // 印がある間の再開待ちは「進んでいる」と数える。消した後に知らせないと、最後の工程が
                // 止まったことに誰も気付けない。
                this.emit(taskId, team.id);
              }
            }
          },
        };
        this.executionScheduler.submit(job);
        if (resuming)
          try {
            this.persistence.clearTeamAttemptStop(current.id, this.isoNow());
          } catch {
            // もう順番待ちに入っている。消せないだけで、再開を失敗にしない。
          }
      } catch (error) {
        this.graphScheduledExecutions.delete(current.id);
        if (this.isEnded(current.id)) {
          if (resuming) throw error;
          continue;
        }
        if (this.persistence.getTeamExecution(current.id).state !== 'waiting_resume')
          this.persistence.transitionTeamExecution({
            executionId: current.id,
            to: 'waiting_resume',
            now: this.isoNow(),
          });
        failures.push(error);
        // 再開では呼び出し元が理由を出す。最初の開始では、始められなかった工程だけを止めて知らせ、
        // 合意済みのほかの工程は始める（残すと、誰も始めないまま「進行中」に見え続ける）。
        if (resuming) throw error;
        this.reportExecutionNotStarted(current.id, GRAPH_NOT_STARTED_MESSAGE, error);
        this.emit(taskId, team.id);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  private async runGraphExecution(
    graph: GraphMissionRecord,
    stepKey: string,
    owner: GraphResourceReservation,
    budget: TeamExecutionBudgetScope,
    reason: 'initial' | 'manual_resume' = 'initial',
  ): Promise<void> {
    const step = graph.steps.find((step) => step.key === stepKey)!;
    const execution = this.persistence.getTeamExecution(step.executionId);
    // A manual resume retires the interrupted message/task/delivery and mints a fresh dispatch
    // inside `beginGraphAttempt`, so this is read only after that call — reading it earlier would
    // send the Worker the retired one. Nothing before the Attempt needs a dispatch.
    let dispatch!: TeamExecutionDispatchRecord;
    const snapshot = this.persistence.getTeamSnapshot(execution.teamId);
    const leader = snapshot.agents.find((agent) => agent.id === execution.createdByAgentId)!;
    const storedWorker = snapshot.agents.find((agent) => agent.id === execution.assigneeAgentId)!;
    const worker = { ...storedWorker, writeCapable: execution.accessMode === 'workspace-write' };
    let attemptId: string | null = null;
    let worktree: TeamMissionWorktreeRecord | null = null;
    let isolation: TeamExecutionIsolationRecord | null = null;
    let report: ReturnType<typeof workerReportSchema.parse> | null = null;
    let runtimeSettled = false;
    try {
      if (!this.persistence.getGraphStepAgreement)
        throw new Error('Graph owner consent lookup is unavailable');
      graph = this.persistence.getGraphStepAgreement(
        graph.missionId,
        stepKey,
        owner.generation,
        owner.id,
      );
      if (!leader || !storedWorker || !['ready', 'waiting'].includes(storedWorker.state))
        throw new Error('Graph Worker is not ready');
      assertNotRetiredManagedLocal(
        worker.modelSelection.connectionId,
        worker.modelSelection.requestedProvider,
      );
      await this.verifyWorkspace?.(graph.taskId);
      const reviewedWorkspace = this.graphWorkspaceResumeDigests.get(execution.id);
      if (reviewedWorkspace !== undefined) {
        const review = await this.inspectGraphWorkspace(
          graph.taskId,
          graph.missionId,
          stepKey,
          true,
        );
        if (review.digest !== reviewedWorkspace)
          throw new Error('Preserved workspace changed before admission; review it again');
      }
      this.persistence.sealTeamExecutionContext({
        taskId: graph.taskId,
        executionId: execution.id,
      });
      if (execution.accessMode === 'workspace-write') {
        const bases = await this.requireWorkspaceWriteEligibility(graph.taskId);
        if (
          this.persistence.getTeamMissionWorktree(execution.id) !== null ||
          (this.persistence.getEffectiveWorkspaceSet(graph.taskId).source === 'task' &&
            bases.every(({ head }) => head !== null) &&
            this.persistence.getTeamExecutionIsolation(execution.id) === null)
        )
          worktree = await this.prepareMissionWorktree(graph.taskId, execution.id, worker.id);
        else
          isolation = await this.prepareExecutionIsolation(graph.taskId, execution.id, worker.id);
      }
      const fresh = await prepareGraphStepWriteFootprints(graph, stepKey, () =>
        graphMissionContextFor(this.persistence, graph.taskId),
      );
      const acquired = this.persistence.acquireGraphResources({
        missionId: graph.missionId,
        stepKey,
        expectedGeneration: step.generation,
        writeFootprints: fresh,
        now: this.isoNow(),
      });
      if (!acquired.acquired || acquired.reservation.id !== owner.id)
        throw new Error('Graph admission changed during preflight');
      if (
        reviewedWorkspace !== undefined &&
        (await this.inspectGraphWorkspace(graph.taskId, graph.missionId, stepKey, true)).digest !==
          reviewedWorkspace
      )
        throw new Error('Preserved workspace changed before dispatch; review it again');
      if (!this.executionScheduler.tryFinishPreflight(execution.id))
        throw new Error('Graph execution canceled before dispatch');
      const started = this.persistence.beginGraphAttempt({
        missionId: graph.missionId,
        stepKey,
        generation: step.generation,
        reservationId: owner.id,
        reason,
        now: this.isoNow(),
      });
      dispatch = this.persistence.getTeamExecutionDispatch(execution.id);
      attemptId = started.attempt.id;
      this.persistence.transitionTeamAttempt({ attemptId, to: 'running', now: this.isoNow() });
      this.persistence.transitionWorkerState(worker.id, 'busy');
      this.persistence.setWorkerCurrentActivity(
        worker.id,
        execution.instruction.content,
        this.isoNow(),
      );
      this.emit(graph.taskId, execution.teamId);
      const dispatched = await this.dispatchWithRetry(
        execution.teamId,
        leader,
        worker,
        dispatch.messageId,
        dispatch.messageSeq,
        execution.instruction.content,
        dispatch.teamTaskId,
        dispatch.doneCriteria,
        execution.id,
        attemptId,
        worktree?.path ?? isolation?.roots.find((root) => root.role === 'primary')?.isolatedPath,
        execution.accessMode,
        isolation
          ? this.runtimeWorkspaceForIsolation(isolation)
          : worktree
            ? // As for a sequential Mission's legacy worktree (issue #570).
              runtimeWorkspaceSetFromLegacyPath(worktree.path)
            : this.runtimeWorkspaceForTask(graph.taskId),
        budget,
      );
      runtimeSettled = true;
      if (this.executionInterruptions.has(execution.id))
        throw new Error('Graph execution interrupted');
      this.persistence.transitionTeamMessageState(dispatch.messageId, 'delivered');
      this.persistence.transitionTeamDelivery({
        messageId: dispatch.messageId,
        to: 'acked',
        now: this.isoNow(),
      });
      budget.settle(dispatched.usage);
      if (dispatched.resolution || dispatched.providerUsage)
        this.persistence.recordTeamAttemptProviderResult(
          attemptId,
          dispatched.resolution,
          dispatched.providerUsage,
        );
      const result = await this.requireWorkspaceWrite(dispatched, {
        worker,
        accessMode: execution.accessMode,
        executionId: execution.id,
        worktree,
        isolation,
      });
      const doneEvidence = result.doneEvidence;
      let changedFiles = [...result.changedFiles];
      if (result.value.status !== 'succeeded') throw new Error(result.value.summary);
      if (worktree) {
        const sealed = await this.worktreeManager!.finalizeChanges({
          agentId: worker.id,
          worktreeId: execution.id,
          repoPath: worktree.repoPath,
          baseHead: worktree.baseHead,
          commitMessage: `Graph Mission ${graph.missionId} step ${stepKey}`,
        });
        changedFiles = [...sealed.changedFiles];
        worktree = this.persistence.updateTeamMissionWorktree({
          executionId: execution.id,
          to: 'ready',
          workerHead: sealed.workerHead,
          changedFiles,
          now: this.isoNow(),
        });
      }
      if (isolation) {
        const finalized = await this.finalizeIsolation({
          isolation,
          agentId: worker.id,
          teamTaskId: dispatch.teamTaskId,
          missionId: graph.missionId,
          stepOrdinal: this.persistence
            .getTeamMission(graph.missionId)
            .steps.find((step) => step.executionId === execution.id)!.ordinal,
        });
        isolation = finalized.isolation;
        changedFiles = [...finalized.changedFiles];
      }
      report = workerReportSchema.parse({
        status: 'completed',
        summary: result.value.summary,
        findings: [],
        changedFiles,
        artifacts: result.value.artifacts,
        verification: result.value.verification,
        risks: result.value.risks,
        nextActions: [],
        doneEvidence,
      });
      if (worktree) worktree = await this.queueMissionWorktreeIntegration(worktree);
      if (isolation) isolation = await this.queueIsolationIntegration(isolation);
      const complete = this.persistence.completeGraphStep({
        missionId: graph.missionId,
        stepKey,
        generation: step.generation,
        reservationId: owner.id,
        attemptId,
        agentId: worker.id,
        teamTaskId: dispatch.teamTaskId,
        report,
        doneEvidence,
        checkpoint: this.captureMissionCheckpoint(graph.taskId, report.summary, changedFiles),
        confirmation: { kind: 'attempt-stopped', attemptId },
        now: this.isoNow(),
      });
      this.persistWorkerResult(
        execution.teamId,
        worker,
        leader,
        result.value,
        execution.id,
        attemptId,
      );
      this.persistence.transitionWorkerState(
        worker.id,
        complete.mission.state === 'completed' ? 'done' : 'waiting',
      );
      if (worktree) await this.cleanupIntegratedMissionWorktree(worktree, worker.id);
      // A Graph step saves no isolation completion, so a cleanup it could not record is not retried.
      if (isolation) await this.cleanupIntegratedExecutionIsolation(isolation, worker.id);
      if (complete.mission.state === 'completed') {
        for (const agent of this.persistence.getTeamSnapshot(execution.teamId).agents) {
          if (
            graph.plan.steps.some((step) => step.workerId === agent.id) &&
            ['ready', 'waiting'].includes(agent.state)
          )
            this.persistence.transitionWorkerState(agent.id, 'done');
        }
        this.finalizeTeamIfWorkersTerminal(execution.teamId);
      }
      this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
    } catch (error) {
      const reason = (error instanceof Error ? error.message : 'Graph execution failed').slice(
        0,
        2000,
      );
      // 止めるよう頼まれて始めなかった工程は、「始められなかった」と知らせず、理由も出さない。
      const canceledBeforeStart = this.executionScheduler.isCancellationRequested(execution.id);
      let screenReason = canceledBeforeStart ? null : reason;
      this.recordWorkerEgressDenial(
        { taskId: graph.taskId, teamId: execution.teamId, missionId: graph.missionId },
        worker.id,
        error,
      );
      const runtimeFailure = workerRuntimeFailureOf(error);
      if (
        attemptId !== null &&
        runtimeFailure !== null &&
        !this.executionInterruptions.has(execution.id)
      )
        this.recordWorkerRuntimeFailure(
          { taskId: graph.taskId, teamId: execution.teamId },
          attemptId,
          worker.id,
          runtimeFailure,
        );
      if (report === null) this.adoptRequestedStop(execution.id, attemptId);
      if (attemptId === null) {
        this.persistence.releaseGraphResources({
          reservationId: owner.id,
          executionId: execution.id,
          generation: step.generation,
          confirmation: { kind: 'not-dispatched' },
          now: this.isoNow(),
        });
        const current = this.persistence.getTeamExecution(execution.id);
        if (!['completed', 'failed', 'canceled'].includes(current.state)) {
          if (current.state !== 'waiting_resume')
            this.persistence.transitionTeamExecution({
              executionId: execution.id,
              to: 'waiting_resume',
              now: this.isoNow(),
            });
          if (!this.executionInterruptions.has(execution.id) && !canceledBeforeStart)
            screenReason = this.reportExecutionNotStarted(
              execution.id,
              GRAPH_NOT_STARTED_MESSAGE,
              error,
            );
        }
      } else if (report !== null && execution.accessMode === 'workspace-write' && runtimeSettled) {
        this.persistence.holdGraphIntegration({
          missionId: graph.missionId,
          stepKey,
          generation: step.generation,
          reservationId: owner.id,
          attemptId,
          agentId: worker.id,
          teamTaskId: dispatch.teamTaskId,
          report,
          doneEvidence: report.doneEvidence,
          reason,
          confirmation: { kind: 'attempt-stopped', attemptId },
          now: this.isoNow(),
        });
        // The held step waits on `waiting_resume` for a person to resume its integration, so the
        // Leader is told it is blocked rather than left waiting for a report (issue #852).
        this.persistWorkerResult(
          execution.teamId,
          worker,
          leader,
          integrationBlockedCompletion(error),
          execution.id,
          attemptId,
        );
      } else {
        // A Turn whose process-tree exit went unconfirmed has already left its runtime, so a stop
        // would return without stopping anything (issue #556). The direct path's rule decides it:
        // only a refusal before this execution started anything is a confirmed stop.
        if (error instanceof WorkerRuntimeExitUnconfirmedError && !runtimeStopConfirmed(error))
          runtimeSettled = false;
        else if (
          !runtimeSettled &&
          !(error instanceof WorkerRuntimeControlError && error.code === 'stop_unconfirmed')
        ) {
          try {
            await this.runtime.stop(worker.id);
            runtimeSettled = true;
          } catch {
            runtimeSettled = false;
          }
        }
        if (runtimeSettled && !this.graphWorkerStopConfirmed(worker.id, execution.id))
          runtimeSettled = false;
        const interruption = this.executionInterruptions.get(execution.id);
        const limited = interruption?.kind === 'limit';
        const outcome = limited
          ? 'interrupted'
          : interruption === undefined
            ? 'failed'
            : 'canceled';
        this.persistence.interruptGraphStep({
          missionId: graph.missionId,
          stepKey,
          generation: step.generation,
          reservationId: owner.id,
          attemptId,
          outcome,
          reason: limited ? (interruption.limitRun?.stopReason ?? reason) : reason,
          confirmation: runtimeSettled
            ? { kind: 'attempt-stopped', attemptId }
            : { kind: 'unconfirmed' },
          now: this.isoNow(),
        });
        // A failed step waits on `waiting_resume` for a person, so the Leader gets its failure
        // report rather than an empty report wait (issue #852). A cancel was asked for and is not.
        if (outcome === 'failed')
          this.persistWorkerResult(
            execution.teamId,
            worker,
            leader,
            workerCompletionSchema.parse({
              status: 'failed',
              summary: reason === '' ? 'Graph execution failed' : reason,
              artifacts: [],
              verification: [
                { name: 'worker-runtime', outcome: 'fail', detail: reason.slice(0, 2_000) },
              ],
              risks: [`人による再開待ち: waiting_resume (${reason.slice(0, 440) || 'failed'})`],
            }),
            execution.id,
            attemptId,
          );
        if (limited) screenReason = limitStoppedActivity(interruption.limitRun?.stopReason ?? null);
        // 止まったと確かめられた上限の停止は、続きから始めるので隔離しない。
        if (!limited || !runtimeSettled) {
          if (worktree) this.quarantineMissionWorktree(execution.id, error);
          if (isolation) this.quarantineExecutionIsolation(execution.id, error);
        }
      }
      const currentWorker = this.persistence
        .getTeamSnapshot(execution.teamId)
        .agents.find((agent) => agent.id === worker.id);
      if (currentWorker?.state === 'busy')
        this.persistence.transitionWorkerState(worker.id, 'waiting');
      this.persistence.setWorkerCurrentActivity(worker.id, screenReason, this.isoNow());
      const control = this.executionInterruptions.get(execution.id);
      if (control?.kind === 'cancel' && runtimeSettled)
        this.persistence.cancelQueuedTeamExecution(execution.id, this.isoNow());
      if (control) {
        this.executionInterruptions.delete(execution.id);
        control.resolve({
          executionId: execution.id,
          state: this.persistence.getTeamExecution(execution.id).state,
        });
        if (control.kind === 'limit' && attemptId !== null)
          this.limitStopSettled(graph.taskId, execution, attemptId, control.limitRun);
      }
    } finally {
      this.graphWorkspaceResumeDigests.delete(execution.id);
      budget.release();
      this.executionScheduler.notifyReadinessChanged();
      this.emit(graph.taskId, execution.teamId);
    }
  }

  /**
   * User-driven restart of one interrupted graph step. Nothing here runs on its own: a Graph
   * Mission that lost its runtime (app restart, crash before dispatch) parks every step on
   * `waiting_resume`, and only this call — reached from a trusted control — puts a single step
   * back in the queue. Work whose Worker already finished is refused so its result is reused by
   * `resumeGraphIntegration` instead of being produced a second time.
   */
  async resumeGraphStep(
    taskId: string,
    missionId: string,
    stepKey: string,
    workspaceReviewDigest?: string,
    /** 「上げて続ける」から。その間に利用者が止めた工程は続けない。 */
    unlessStopped = false,
  ): Promise<TeamMissionSummary> {
    return this.enqueue(taskId, async () => {
      const graph = this.persistence.getGraphTeamMission(missionId);
      const step = graph?.steps.find((step) => step.key === stepKey);
      if (!graph || !step || graph.taskId !== taskId)
        throw new Error('Graph step does not belong to Task');
      // A Mission that was canceled or already finished owns no resumable work: its steps keep
      // whatever state they were parked in, and dispatching one would restart a Worker for an
      // abandoned agreement.
      const mission = this.persistence.getTeamMission(missionId);
      if (['completed', 'failed', 'canceled'].includes(mission.state))
        throw new Error('Graph Mission is not resumable');
      const execution = this.persistence.getTeamExecution(step.executionId);
      if (execution.state !== 'waiting_resume' || this.graphScheduledExecutions.has(execution.id))
        throw new Error('Graph step is not waiting for manual resume');
      const assertNotStopped = () => {
        const latest = this.persistence.listTeamAttempts(execution.id).at(-1);
        if (unlessStopped && latest?.terminalReason === 'user_canceled')
          throw new TeamResumeRefusedError('この作業は止められたため、続けていません。');
      };
      assertNotStopped();
      assertNotRetiredManagedLocal(
        execution.modelSelection.connectionId,
        execution.modelSelection.requestedProvider,
      );
      this.assertConnectionCapacity(execution);
      this.assertBudgetRoom(execution);
      const { owners, hold } = this.graphIntegrationHoldFor(missionId, execution.id);
      // A sealed result is agreed work. Re-running the Worker would discard it, so the integration
      // path stays the only way forward.
      if (hold !== null) throw new Error('Completed graph work must resume integration');
      const preserved =
        this.persistence.getTeamMissionWorktree(execution.id) ||
        this.persistence.getTeamExecutionIsolation(execution.id);
      if (preserved && !workspaceReviewDigest)
        throw new Error('Interrupted write work requires review of its preserved workspace');
      await this.verifyWorkspace?.(taskId);
      await prepareGraphStepWriteFootprints(graph, stepKey, () =>
        graphMissionContextFor(this.persistence, taskId),
      );
      const document = this.persistence.getGraphDocument(taskId);
      if (!document || document.semanticDigest !== graph.semanticDigest)
        throw new Error('Graph agreement changed');
      const context = graphMissionContextFor(this.persistence, taskId);
      for (const source of document.sources) {
        const root = context.workspace.roots.find((root) => root.rootId === source.rootId);
        if (
          (await previewGraphSource(source, root?.path ?? null, context.policyEpoch)).status !==
          'current'
        )
          throw new Error('Graph source evidence changed; update the agreement');
      }
      // A restart is not proof that a dispatched runner stopped; make Main observe the stop before
      // the quarantined reservation is released to the new Attempt.
      if (
        preserved &&
        (this.graphIntegrationWorkers.has(execution.assigneeAgentId) ||
          this.executionScheduler
            .snapshot()
            .activeExecutionIds.some(
              (id) =>
                this.persistence.getTeamExecution(id).assigneeAgentId === execution.assigneeAgentId,
            ))
      )
        throw new Error('Graph workspace Worker is still active');
      if (owners.some((owner) => owner.attemptId !== null)) {
        await this.runtime.stop(execution.assigneeAgentId);
        // The reservation stays quarantined, so no other step takes its resources meanwhile.
        if (!this.graphWorkerStopConfirmed(execution.assigneeAgentId, execution.id))
          throw new Error('Graph Worker stop is unconfirmed');
      }
      if (preserved) {
        const review = await this.inspectGraphWorkspace(taskId, missionId, stepKey);
        if (review.digest !== workspaceReviewDigest)
          throw new Error('Preserved workspace changed; review it again');
      }
      assertNotStopped();
      for (const owner of owners)
        this.persistence.releaseGraphResources({
          reservationId: owner.id,
          executionId: execution.id,
          generation: owner.generation,
          confirmation:
            owner.attemptId === null
              ? { kind: 'not-dispatched' }
              : { kind: 'attempt-stopped', attemptId: owner.attemptId },
          now: this.isoNow(),
        });
      try {
        if (preserved && workspaceReviewDigest) {
          if (this.persistence.getTeamExecutionIsolation(execution.id)) {
            if (!this.persistence.resumeGraphExecutionIsolation)
              throw new Error('Graph workspace continuation is unavailable');
            this.persistence.resumeGraphExecutionIsolation(execution.id, this.isoNow());
          }
          this.graphWorkspaceResumeDigests.set(execution.id, workspaceReviewDigest);
        }
        await this.scheduleGraphMission(taskId, missionId, stepKey);
      } catch (error) {
        this.graphWorkspaceResumeDigests.delete(execution.id);
        // The reservations are gone but the step is still `waiting_resume`, so the user can ask
        // again once the reason is fixed. Say what stopped it instead of leaving a silent button.
        if (!this.isEnded(execution.id))
          this.persistence.setWorkerCurrentActivity(
            execution.assigneeAgentId,
            (error instanceof Error ? error.message : 'Graph step resume failed').slice(0, 2000),
            this.isoNow(),
          );
        this.emit(taskId, execution.teamId);
        throw error;
      }
      this.emit(taskId, execution.teamId);
      return this.missionSummary(this.persistence.getTeamMission(missionId));
    });
  }

  async requestGraphConstraintUpdate(
    input: GraphMissionUpdateInput,
    requestId: string,
    validate: () => void,
  ): Promise<GraphMissionUpdateReview> {
    return this.enqueue(input.taskId, async () => {
      validate();
      if (!this.persistence.stageGraphConstraintUpdate)
        throw new Error('Graph updates are unavailable');
      const existing = this.persistence.getGraphPendingUpdate?.(input.missionId);
      const pending =
        (existing?.renderRevision === input.renderRevision ? existing : null) ??
        this.persistence.stageGraphConstraintUpdate({
          taskId: input.taskId,
          missionId: input.missionId,
          expectedSemanticRevision: input.expectedSemanticRevision,
          renderRevision: input.renderRevision,
          requestId,
          now: this.isoNow(),
        });
      if (
        pending.taskId !== input.taskId ||
        pending.renderRevision !== input.renderRevision ||
        pending.expectedSemanticRevision !== input.expectedSemanticRevision
      )
        throw new Error('Another graph update is already pending');
      const graph = this.persistence.getGraphTeamMission(input.missionId)!;
      const stopped = await Promise.allSettled(
        pending.affectedKeys.map(async (key) => {
          const mapping = graph.steps.find((step) => step.key === key)!;
          const execution = this.persistence.getTeamExecution(mapping.executionId);
          if (execution.state === 'running') {
            await this.interruptRunningExecution(execution, 'graph-update', null);
            return;
          }
          if (!['assigned', 'queued', 'waiting_resume'].includes(execution.state))
            throw new Error('Affected graph step cannot be stopped for an update');
          this.executionScheduler.cancelQueued(execution.id);
          this.persistence.transitionTeamExecution({
            executionId: execution.id,
            to: 'waiting_resume',
            now: this.isoNow(),
          });
          if (!this.executionScheduler.snapshot().activeExecutionIds.includes(execution.id)) {
            this.graphScheduledExecutions.delete(execution.id);
            const owners = this.graphIntegrationHoldFor(input.missionId, execution.id);
            if (owners.hold) throw new Error('Sealed graph work requires integration');
            if (owners.owners.some((owner) => owner.attemptId !== null)) {
              if (
                this.executionScheduler
                  .snapshot()
                  .activeExecutionIds.some(
                    (id) =>
                      this.persistence.getTeamExecution(id).assigneeAgentId ===
                      execution.assigneeAgentId,
                  )
              )
                throw new Error('Graph Worker is active in another step');
              await this.runtime.stop(execution.assigneeAgentId);
              if (!this.graphWorkerStopConfirmed(execution.assigneeAgentId, execution.id))
                throw new Error('Graph Worker stop is unconfirmed');
            }
            for (const owner of owners.owners)
              this.persistence.releaseGraphResources({
                reservationId: owner.id,
                executionId: execution.id,
                generation: owner.generation,
                confirmation: owner.attemptId
                  ? { kind: 'attempt-stopped', attemptId: owner.attemptId }
                  : { kind: 'not-dispatched' },
                now: this.isoNow(),
              });
          }
        }),
      );
      const failed = stopped.find((result) => result.status === 'rejected');
      this.emit(input.taskId, this.persistence.getTeamMission(input.missionId).teamId);
      if (failed?.status === 'rejected') throw failed.reason;
      const affectedIds = new Set(
        graph.steps
          .filter((step) => pending.affectedKeys.includes(step.key))
          .map((step) => step.executionId),
      );
      const deadline = Date.now() + 30000;
      while (
        this.executionScheduler.snapshot().activeExecutionIds.some((id) => affectedIds.has(id))
      ) {
        if (Date.now() >= deadline)
          throw new Error('Affected graph work has not confirmed stopping');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      validate();
      return (await this.inspectGraphConstraintUpdate(input)).review;
    });
  }

  async reviewGraphConstraintUpdate(
    input: GraphMissionUpdateInput,
  ): Promise<GraphMissionUpdateReview> {
    // Read-only status must remain observable while a requested stop waits for its runtime.
    return (await this.inspectGraphConstraintUpdate(input)).review;
  }

  /**
   * `workspaces` carries the content digest of every retained workspace this review actually read
   * and checked against both write scopes, keyed by step. Re-agreement commits before it can read
   * those workspaces again, and the commit moves the generation, semantic digest and policy epoch
   * that `digest` binds — so this content-only digest is the only thing that can prove the bytes
   * being resumed are still the reviewed bytes.
   */
  private async inspectGraphConstraintUpdate(
    input: GraphMissionUpdateInput,
  ): Promise<{ review: GraphMissionUpdateReview; workspaces: Map<string, string> }> {
    const pending = this.persistence.getGraphPendingUpdate?.(input.missionId);
    const graph = this.persistence.getGraphTeamMission(input.missionId);
    const proposed = this.persistence.getGraphDocument(input.taskId);
    if (
      !pending ||
      !graph ||
      graph.taskId !== input.taskId ||
      pending.renderRevision !== input.renderRevision ||
      pending.expectedSemanticRevision !== input.expectedSemanticRevision ||
      graph.semanticRevision !== input.expectedSemanticRevision ||
      !proposed?.missionPlan ||
      proposed.renderRevision !== input.renderRevision ||
      proposed.id !== graph.graphId ||
      ['completed', 'failed', 'canceled'].includes(
        this.persistence.getTeamMission(graph.missionId).state,
      )
    )
      throw new Error('Graph update proposal or agreement changed');
    const context = () => graphMissionContextFor(this.persistence, input.taskId);
    const candidate = { ...graph, plan: proposed.missionPlan };
    const images: { stepKey: string; digest: string }[] = [];
    const workspaces = new Map<string, string>();
    for (const key of pending.affectedKeys) {
      const mapping = graph.steps.find((step) => step.key === key)!;
      const execution = this.persistence.getTeamExecution(mapping.executionId);
      if (
        execution.state !== 'waiting_resume' ||
        this.graphScheduledExecutions.has(execution.id) ||
        this.executionInterruptions.has(execution.id) ||
        this.graphIntegrationWorkers.has(execution.assigneeAgentId) ||
        this.persistence
          .listGraphResourceReservations(graph.missionId)
          .some((owner) => owner.executionId === execution.id && owner.state !== 'released') ||
        this.persistence
          .listTeamAttempts(execution.id)
          .some(
            (attempt) =>
              !['completed', 'failed', 'canceled', 'interrupted'].includes(attempt.state),
          )
      )
        throw new Error('Affected graph work has not confirmed stopping');
      await prepareGraphStepWriteFootprints(graph, key, context);
      const newFootprints = await prepareGraphStepWriteFootprints(candidate, key, context);
      const worktree = this.persistence.getTeamMissionWorktree(execution.id);
      const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
      if (worktree || isolation) {
        const image = await this.inspectGraphWorkspace(
          input.taskId,
          input.missionId,
          key,
          false,
          true,
        );
        const originalOwner = this.persistence
          .listGraphResourceReservations(graph.missionId)
          .filter((owner) => owner.executionId === execution.id)
          .at(-1);
        if (!originalOwner) throw new Error('Original write scope is unavailable');
        const repositories = worktree
          ? [{ ordinal: 1, repoPath: worktree.repoPath }]
          : isolation!.repositories;
        for (const repository of repositories) {
          const paths = image.files
            .filter((file) => file.repository === repository.ordinal)
            .map((file) => file.path);
          await assertGraphWritePathCoverage(
            graph,
            key,
            originalOwner.writeFootprints,
            repository.repoPath,
            paths,
          );
          await assertGraphWritePathCoverage(
            candidate,
            key,
            newFootprints,
            repository.repoPath,
            paths,
          );
        }
        images.push({ stepKey: key, digest: image.digest });
        workspaces.set(key, image.contentDigest);
      }
    }
    for (const source of proposed.sources) {
      const current = context();
      if (
        (
          await previewGraphSource(
            source,
            current.workspace.roots.find((root) => root.rootId === source.rootId)?.path ?? null,
            current.policyEpoch,
          )
        ).status !== 'current'
      )
        throw new Error('Graph source evidence changed before re-agreement');
    }
    if (
      context().policyEpoch !== graph.policyEpoch ||
      context().workspace.digest !== graph.workspaceDigest ||
      this.persistence.getGraphDocument(input.taskId)?.renderRevision !== input.renderRevision ||
      this.persistence.getGraphPendingUpdate?.(input.missionId)?.requestId !== pending.requestId ||
      this.persistence.getGraphTeamMission(input.missionId)?.semanticRevision !==
        input.expectedSemanticRevision
    )
      throw new Error('Graph update context changed during review');
    return {
      review: {
        ...input,
        requestId: pending.requestId,
        changedKeys: pending.changedKeys,
        affectedKeys: pending.affectedKeys,
        beforeRenderRevision: graph.renderRevision,
        contextDigest: createHash('sha256')
          .update(JSON.stringify([pending, proposed.semanticDigest, graph.contextDigest, images]))
          .digest('hex'),
      },
      workspaces,
    };
  }

  async agreeGraphConstraintUpdate(
    input: GraphMissionUpdateAgreement,
    consentId: string,
    validate: () => void,
  ): Promise<TeamMissionSummary> {
    return this.enqueue(input.taskId, async () => {
      validate();
      const { requestId: _requestId, contextDigest: _digest, ...request } = input;
      const { review, workspaces } = await this.inspectGraphConstraintUpdate(request);
      if (review.requestId !== input.requestId || review.contextDigest !== input.contextDigest)
        throw new Error('Graph update review changed; inspect the difference again');
      validate();
      if (!this.persistence.commitGraphConstraintUpdate)
        throw new Error('Graph updates are unavailable');
      const graph = this.persistence.commitGraphConstraintUpdate({
        taskId: input.taskId,
        missionId: input.missionId,
        requestId: input.requestId,
        consentId,
        now: this.isoNow(),
      });
      // The update is committed, so one step that cannot resume must not strand the others on
      // `waiting_resume` with a resume digest nobody will clear. Each step is attempted on its own
      // and reports its own reason, exactly as `resumeGraphMissionStep` does for a single step.
      const stranded: string[] = [];
      for (const key of review.affectedKeys) {
        const executionId = graph.steps.find((step) => step.key === key)!.executionId;
        try {
          const execution = this.persistence.getTeamExecution(executionId);
          assertNotRetiredManagedLocal(
            execution.modelSelection.connectionId,
            execution.modelSelection.requestedProvider,
          );
          const preserved = Boolean(
            this.persistence.getTeamMissionWorktree(executionId) ||
            this.persistence.getTeamExecutionIsolation(executionId),
          );
          const reviewed = workspaces.get(key);
          // Re-reading after the commit is not a review: nothing here re-checks the retained paths
          // against the write scope the owner actually held. Resume only what the review read and
          // approved, so neither an edit made during the commit nor a file that only the widened
          // scope would cover can enter the workspace unexamined.
          if (preserved !== (reviewed !== undefined))
            throw new Error(
              'Preserved graph workspace changed during re-agreement; review it again',
            );
          if (preserved) {
            const image = await this.inspectGraphWorkspace(input.taskId, input.missionId, key);
            if (image.contentDigest !== reviewed)
              throw new Error(
                'Preserved graph workspace changed during re-agreement; review it again',
              );
            if (this.persistence.getTeamExecutionIsolation(executionId))
              this.persistence.resumeGraphExecutionIsolation?.(executionId, this.isoNow());
            this.graphWorkspaceResumeDigests.set(executionId, image.digest);
          }
          await this.scheduleGraphMission(input.taskId, input.missionId, key);
        } catch (error) {
          this.graphWorkspaceResumeDigests.delete(executionId);
          stranded.push(key);
          this.persistence.setWorkerCurrentActivity(
            this.persistence.getTeamExecution(executionId).assigneeAgentId,
            (error instanceof Error ? error.message : 'Graph step resume failed').slice(0, 2000),
            this.isoNow(),
          );
        }
      }
      this.emit(input.taskId, this.persistence.getTeamMission(input.missionId).teamId);
      if (stranded.length)
        throw new Error(`Graph steps could not resume after the update: ${stranded.join(', ')}`);
      return this.missionSummary(this.persistence.getTeamMission(input.missionId));
    });
  }

  async reviewGraphPreservedWorkspace(
    taskId: string,
    missionId: string,
    stepKey: string,
  ): Promise<GraphWorkspaceReview> {
    return this.enqueue(taskId, async () => {
      // `graphWorkspaceReviewSchema` is strict, and the content digest is a Main-side comparison
      // key rather than anything the Renderer agrees to, so it never leaves this process.
      const { digest, files } = await this.inspectGraphWorkspace(taskId, missionId, stepKey);
      return { digest, files };
    });
  }

  private async inspectGraphWorkspace(
    taskId: string,
    missionId: string,
    stepKey: string,
    admission = false,
    updating = false,
  ): Promise<GraphWorkspaceReview & { contentDigest: string }> {
    const graph = this.persistence.getGraphTeamMission(missionId);
    const mapping = graph?.steps.find((step) => step.key === stepKey);
    const mission = this.persistence.getTeamMission(missionId);
    if (
      !graph ||
      !mapping ||
      graph.taskId !== taskId ||
      ['completed', 'failed', 'canceled'].includes(mission.state)
    )
      throw new Error('Graph workspace does not belong to a resumable Mission');
    const execution = this.persistence.getTeamExecution(mapping.executionId);
    if (
      execution.state !== 'waiting_resume' ||
      (!admission && this.graphScheduledExecutions.has(execution.id)) ||
      this.executionInterruptions.has(execution.id) ||
      this.graphIntegrationWorkers.has(execution.assigneeAgentId)
    )
      throw new Error('Graph workspace still has active work');
    if (
      this.executionScheduler
        .snapshot()
        .activeExecutionIds.some(
          (id) =>
            (!admission || id !== execution.id) &&
            this.persistence.getTeamExecution(id).assigneeAgentId === execution.assigneeAgentId,
        )
    )
      throw new Error('Graph workspace Worker is still active');
    if (this.graphIntegrationHoldFor(missionId, execution.id).hold)
      throw new Error('Completed graph work must resume integration');
    if (
      !updating &&
      this.persistence.getGraphDocument(taskId)?.semanticDigest !== graph.semanticDigest
    )
      throw new Error('Graph agreement changed');
    if (
      updating &&
      !this.persistence.getGraphPendingUpdate?.(missionId)?.affectedKeys.includes(stepKey)
    )
      throw new Error('Graph update was not requested for this step');
    await this.verifyWorkspace?.(taskId);
    await prepareGraphStepWriteFootprints(graph, stepKey, () =>
      graphMissionContextFor(this.persistence, taskId),
    );
    const worktree = this.persistence.getTeamMissionWorktree(execution.id);
    const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
    for (const root of isolation?.roots ?? []) {
      if (
        !root.isolatedIdentity ||
        (await workspaceMutationBinding(root.isolatedPath)).rootIdentityDigest !==
          root.isolatedIdentity
      )
        throw new Error('Preserved isolation root identity changed');
    }
    const repositories = worktree
      ? [
          {
            ordinal: 1,
            repoPath: worktree.repoPath,
            worktreePath: worktree.path,
            baseHead: worktree.baseHead,
            workerHead: worktree.workerHead,
            integratedHead: worktree.integratedHead,
            state: worktree.state,
          },
        ]
      : isolation?.repositories;
    if (
      !this.worktreeManager ||
      !repositories?.length ||
      repositories.some(
        (repo) =>
          repo.workerHead ||
          repo.integratedHead ||
          !['created', 'active', 'quarantined'].includes(repo.state),
      )
    )
      throw new Error('Preserved workspace has sealed or unavailable work');
    const images = [];
    for (const repo of repositories) {
      const image = await reviewGraphWorkspace(
        this.worktreeManager,
        {
          agentId: execution.assigneeAgentId,
          worktreeId: worktree ? execution.id : isolationWorktreeId(execution.id, repo.ordinal),
          repoPath: repo.repoPath,
          path: repo.worktreePath,
          baseHead: repo.baseHead,
        },
        (root) => this.persistence.openGraphWorkspaceObservation?.(root) ?? null,
      );
      images.push({ repository: repo.ordinal, ...image });
    }
    if (images.reduce((count, image) => count + image.changedFiles.length, 0) > 500)
      throw new Error('Preserved workspace has too many changes to review');
    return {
      digest: createHash('sha256')
        .update(
          JSON.stringify([
            taskId,
            missionId,
            mapping.key,
            mapping.generation,
            graph.semanticDigest,
            graph.policyEpoch,
            images,
          ]),
        )
        .digest('hex'),
      // `digest` also binds the generation, semantic digest and policy epoch, every one of which a
      // committed constraint update moves, so it can only ever compare two reads of the same
      // agreement. This covers the retained bytes alone — still tied to the step they were read
      // from — and is what a re-agreement compares across its own commit.
      contentDigest: createHash('sha256')
        .update(JSON.stringify([taskId, missionId, mapping.key, images]))
        .digest('hex'),
      files: images.flatMap((image) =>
        image.changedFiles.map((path) => ({ repository: image.repository, path })),
      ),
    };
  }

  /**
   * Whether a Graph step's Worker counts as stopped once its Turn or a stop of it returned, so its
   * reservation may be released as `attempt-stopped` (issue #556). A returned stop proves nothing
   * while the runtime still counts a Turn of this execution as possibly running: a Turn whose exit
   * went unconfirmed has already left the runtime, so the stop returned without stopping it.
   */
  private graphWorkerStopConfirmed(agentId: string, executionId: string): boolean {
    return this.runtime.hasUnsettledTurn?.(agentId, executionId) !== true;
  }

  /**
   * The one reading of "is this step's Worker result already sealed and only waiting on repository
   * integration?". `missionSummary` (which decides whether the UI offers a step resume or an
   * integration resume) and `resumeGraphStep` (which refuses to re-run a sealed step) must agree
   * exactly, or the UI offers a button the call then rejects. A hold outlives the reservation it
   * was taken on — `releaseGraphResources` only refuses while the hold is active, and the row is
   * dropped separately — so a released owner is inspected too when nothing is held any more.
   */
  private graphIntegrationHoldFor(
    missionId: string,
    executionId: string,
  ): {
    owner: GraphResourceReservation | null;
    owners: readonly GraphResourceReservation[];
    hold: GraphIntegrationHold | null;
  } {
    const mine = this.persistence
      .listGraphResourceReservations(missionId)
      .filter((owner) => owner.executionId === executionId);
    const owners = mine.filter((owner) => owner.state !== 'released');
    const inspected = owners.length ? owners : mine.slice(-1);
    return {
      owner: inspected[0] ?? null,
      owners,
      hold:
        inspected
          .map((owner) => this.persistence.getGraphIntegrationHold(owner.id))
          .find((hold) => hold !== null) ?? null,
    };
  }

  /** Main-only graph continuation. The agreed result and stop record are reused, never a new Worker run. */
  async resumeGraphIntegration(
    taskId: string,
    missionId: string,
    stepKey: string,
  ): Promise<TeamMissionSummary> {
    const executionId = this.persistence
      .getGraphTeamMission(missionId)
      ?.steps.find(({ key }) => key === stepKey)?.executionId;
    const guard = this.requesterGuard(taskId, null);
    return this.enqueueResume(taskId, executionId, guard, async () => {
      const team = this.persistence.getTeamByTask(taskId);
      const graph = this.persistence.getGraphTeamMission(missionId);
      const mission = this.persistence.getTeamMission(missionId);
      const step = graph?.steps.find((step) => step.key === stepKey);
      if (!team || !graph || graph.taskId !== taskId || mission.teamId !== team.id || !step)
        throw new Error('Graph integration does not belong to Task');
      const execution = this.persistence.getTeamExecution(step.executionId);
      const reservations = this.persistence.listGraphResourceReservations(missionId);
      if (
        execution.state === 'completed' &&
        !reservations.some((row) => row.executionId === execution.id && row.state !== 'released')
      ) {
        // An earlier call can have released the reservation and then failed before the hold, Worker
        // and Team end states were saved, so reconcile them again (idempotent).
        // A resumed step has one row per owner generation, so every one may still own a hold.
        const released = reservations.filter((row) => row.executionId === execution.id);
        if (released.length > 0) {
          this.reconcileGraphStepFinish(
            team.id,
            graph,
            execution,
            released.map(({ id }) => id),
            mission.state,
          );
          this.emit(taskId, team.id);
        }
        return this.missionSummary(mission);
      }
      const owner = reservations.find(
        (row) => row.executionId === execution.id && row.state !== 'released',
      );
      if (!owner) throw new Error('Graph integration ownership is missing');
      if (
        this.graphIntegrationWorkers.has(execution.assigneeAgentId) ||
        this.persistence
          .listTeamExecutions(team.id)
          .some(
            (other) =>
              other.id !== execution.id &&
              other.assigneeAgentId === execution.assigneeAgentId &&
              other.state === 'running',
          )
      )
        throw new Error('Graph integration Worker is busy');
      this.graphIntegrationWorkers.add(execution.assigneeAgentId);
      let integrated = (): void => undefined;
      try {
        await this.verifyWorkspace?.(taskId);
        await prepareGraphStepWriteFootprints(graph, stepKey, () =>
          graphMissionContextFor(this.persistence, taskId),
        );
        const hold = this.persistence.prepareGraphIntegrationResume(owner.id, this.isoNow());
        integrated = countUp(this.resumingIntegrations, execution.id);
        this.emit(taskId, team.id);
        let isolation = this.persistence.getTeamExecutionIsolation(execution.id);
        let worktree = this.persistence.getTeamMissionWorktree(execution.id);
        try {
          if (isolation !== null) {
            await this.assertGraphIntegrationScope(execution.id, isolation.repositories);
            isolation =
              isolation.phase === 'completed'
                ? await this.revalidateIntegratedIsolation(isolation)
                : await this.queueIsolationIntegration(isolation);
          } else if (worktree !== null && this.worktreeManager !== undefined) {
            if (worktree.state === 'ready')
              worktree = await this.queueMissionWorktreeIntegration(worktree);
            else {
              if (
                !worktree.workerHead ||
                !worktree.integratedHead ||
                !['integrated', 'cleaned'].includes(worktree.state)
              )
                throw new Error('Graph worktree has no resumable integration');
              await this.assertGraphIntegrationScope(execution.id, [
                {
                  repoPath: worktree.repoPath,
                  baseHead: worktree.baseHead,
                  workerHead: worktree.workerHead,
                },
              ]);
              const verified = await this.worktreeManager.revalidateIntegration({
                repoPath: worktree.repoPath,
                baseHead: worktree.baseHead,
                workerHead: worktree.workerHead,
                integratedHead: worktree.integratedHead,
              });
              if (verified.integratedHead !== worktree.integratedHead)
                throw new Error('Graph integrated HEAD changed');
            }
          } else throw new Error('Graph integration worktree is missing');
          const result = this.persistence.completeGraphStep({
            missionId,
            stepKey,
            generation: hold.generation,
            reservationId: hold.reservationId,
            attemptId: hold.attemptId,
            agentId: hold.agentId,
            teamTaskId: hold.teamTaskId,
            report: hold.report,
            doneEvidence: hold.doneEvidence,
            integrationResumeOrdinal: hold.resumeOrdinal,
            confirmation: { kind: 'attempt-stopped', attemptId: hold.attemptId },
            checkpoint: this.captureMissionCheckpoint(
              taskId,
              hold.report.summary,
              hold.report.changedFiles,
            ),
            now: this.isoNow(),
          });
          this.reportResumedIntegration(team.id, execution.id, hold.attemptId, hold.report);
          // A Graph step saves no isolation completion, so a cleanup it could not record is not
          // retried.
          if (isolation !== null)
            await this.cleanupIntegratedExecutionIsolation(isolation, hold.agentId);
          else if (worktree !== null)
            await this.cleanupIntegratedMissionWorktree(worktree, hold.agentId);
          this.reconcileGraphStepFinish(
            team.id,
            graph,
            execution,
            [owner.id],
            result.mission.state,
          );
          this.executionScheduler.notifyReadinessChanged();
          this.emit(taskId, team.id);
          return this.missionSummary(result.mission);
        } catch (error) {
          if (this.persistence.getTeamExecution(execution.id).state !== 'completed')
            this.persistence.pauseGraphIntegrationResume(
              owner.id,
              hold.resumeOrdinal,
              (error instanceof Error ? error.message : 'Graph integration failed').slice(0, 2000),
              this.isoNow(),
            );
          this.emit(taskId, team.id);
          throw error;
        }
      } finally {
        integrated();
        this.graphIntegrationWorkers.delete(execution.assigneeAgentId);
        this.executionScheduler.notifyReadinessChanged();
      }
    });
  }

  /**
   * 途中で中断した、Mission ではない担当の作業を続きから再開する。画面のボタンと Leader の道具の
   * 両方がここを通る。
   *
   * 前の担当が書いた変更は、その作業のために分けた作業場所に残っている。同じ場所で続けるので、場所が
   * 記録した物のままかを先に確かめ、違えば何も動かさずに理由を返す。止めた作業は終わった状態、隔離中の
   * 作業は隔離の記録で断る。確かめることと待ち行列に戻すことは Team の順番待ちの中で行うので、
   * 二重に始まらず、先に押された停止が必ず勝つ（後の停止は、待ち行列か実行中の担当を止める）。
   */
  async resumeExecution(
    taskId: string,
    executionId: string,
    requesterAgentId: string | null = null,
    accessCeiling: TeamExecutionAccess = 'read-only',
    contextOwner?: TeamContextOwner,
  ): Promise<TeamDetail> {
    const waiting = this.requireResumableExecution(
      taskId,
      executionId,
      requesterAgentId,
      accessCeiling,
    );
    // 担当は終わっていて、変更の取り込みだけが残っている。担当をもう一度動かさない。
    if (this.persistence.getTeamExecutionIsolationCompletion(waiting.id) !== null)
      return this.resumeExecutionIntegration(taskId, executionId, requesterAgentId, contextOwner);
    const guard = this.requesterGuard(taskId, requesterAgentId, contextOwner);
    return this.enqueueResume(taskId, waiting.id, guard, async (assertRequester) => {
      const execution = this.requireResumableExecution(
        taskId,
        executionId,
        requesterAgentId,
        accessCeiling,
      );
      const team = this.persistence.getTeam(execution.teamId);
      const worker = this.persistence
        .getTeamSnapshot(team.id)
        .agents.find(({ id }) => id === execution.assigneeAgentId);
      // AI が自動で始めた Turn は、2 回失敗した仕事を同じまま続けない。画面からの再開は止めない。
      const turnId = this.persistence.getActiveTurnId(taskId);
      if (
        (requesterAgentId !== null || contextOwner !== undefined) &&
        turnId !== null &&
        this.persistence.isAutoStartedTurn(taskId, turnId)
      ) {
        const repeated = repeatedFailureBeforeResume(
          this.persistence.listTeamTries(team.id),
          this.persistence.listTeamContinuations(team.id),
          {
            instruction: execution.instruction.content,
            doneCriteria: this.persistence.getTeamExecutionDispatch(execution.id).doneCriteria,
            assignedAt: execution.assignedAt,
          },
        );
        if (repeated !== null) throw new TeamRepeatedFailureError(repeated);
      }
      if (requesterAgentId !== null || contextOwner !== undefined)
        this.assertAgentMayResume(execution.id);
      if (team.state !== 'active' || worker === undefined)
        throw new TeamResumeRefusedError('Teamが動いていないため、この作業は再開できません。');
      if (
        this.runtime.hasUnsettledTurn?.(worker.id, execution.id) === true ||
        this.runtime.hasUnsettledWorker?.(worker.id) === true
      )
        throw new TeamResumeRefusedError(WORKER_EXIT_UNKNOWN_MESSAGE);
      if (!['ready', 'waiting'].includes(worker.state))
        throw new TeamResumeRefusedError(
          'この担当は、今は作業を受けられません。新しい担当に頼んでください。',
        );
      assertNotRetiredManagedLocal(
        execution.modelSelection.connectionId,
        execution.modelSelection.requestedProvider,
      );
      this.assertConnectionCapacity(execution);
      this.assertBudgetRoom(execution);
      await this.verifyWorkspace?.(taskId);
      assertRequester();
      if (execution.accessMode === 'workspace-write')
        this.assertPreservedWorkspace(taskId, execution.id);
      this.persistence.prepareTeamExecutionResume({
        executionId: execution.id,
        now: this.isoNow(),
      });
      this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
      this.schedulePersistedExecution(taskId, execution.id, 'manual_resume');
      this.emit(taskId, team.id);
      return this.detail(team.id);
    });
  }

  private requireResumableExecution(
    taskId: string,
    executionId: string,
    requesterAgentId: string | null,
    accessCeiling: TeamExecutionAccess,
  ): TeamExecutionRecord {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) throw new Error('Team not found');
    const execution = this.persistence.getTeamExecution(executionId);
    if (execution.teamId !== team.id) throw new Error('Execution does not belong to Task Team');
    if (requesterAgentId !== null && execution.createdByAgentId !== requesterAgentId)
      throw new Error('Manager may only resume executions it assigned');
    if (
      requesterAgentId !== null &&
      accessCeiling === 'read-only' &&
      execution.accessMode === 'workspace-write'
    )
      throw new Error('read-only execution cannot resume a workspace-write execution');
    this.assertManagerGraphScope(
      team.id,
      requesterAgentId,
      execution.accessMode === 'workspace-write' ? [execution.id] : [],
    );
    if (this.persistence.getTeamMissionForExecution(execution.id) !== null)
      throw new TeamResumeRefusedError(
        'この作業は、順番の決まった計画の一部です。計画のほうから再開してください。',
      );
    if (execution.state !== 'waiting_resume')
      throw new TeamResumeRefusedError(
        execution.state === 'canceled'
          ? EXECUTION_STOPPED_MESSAGE
          : 'この作業は、再開を待っている状態ではありません。',
      );
    return execution;
  }

  /** 前の担当が使った作業場所が、記録した物のままか。違えば、書きかけの変更に触らずに断る。 */
  private assertPreservedWorkspace(taskId: string, executionId: string): void {
    const isolation = this.persistence.getTeamExecutionIsolation(executionId);
    if (isolation === null) return;
    if (isolation.phase === 'quarantined')
      throw new TeamResumeRefusedError(ISOLATION_QUARANTINED_MESSAGE);
    if (isolation.phase !== 'preparing' && isolation.phase !== 'running')
      throw new TeamResumeRefusedError('この作業は、変更の取り込みの途中のため再開できません。');
    const bindings = this.persistence.getEffectiveWorkspaceMutationBindings(taskId);
    for (const root of isolation.roots) {
      if (bindings.get(root.rootId)?.rootIdentityDigest !== root.identity)
        throw new TeamResumeRefusedError(
          '作業フォルダーが、この作業を始めた時と変わっているため再開できません。元のフォルダーに戻してから、もう一度お試しください。',
        );
      if (
        root.isolatedIdentity !== null &&
        currentWorkspaceRootIdentityDigest(root.isolatedPath) !== root.isolatedIdentity
      )
        throw new TeamResumeRefusedError(
          '書きかけの変更を置いた作業場所が見つからないか、別の物に入れ替わっているため、再開できません。',
        );
    }
  }

  private assertConnectionCapacity(execution: TeamExecutionRecord): void {
    if (execution.modelSelection.connectionId === null) return;
    const connection = this.persistence.getProviderConnection(
      execution.modelSelection.connectionId,
    );
    const admission = new ConnectionAdmissionController();
    admission.configure(connection);
    if (
      admission.waitReason({
        executionId: execution.id,
        teamId: execution.teamId,
        connectionId: connection.id,
        queueOrdinal: execution.queueOrdinal ?? 0,
        queuedAt: execution.queuedAt ?? this.isoNow(),
        estimatedTokens: TEAM_EXECUTION_ESTIMATE.tokens,
      }) === 'tokens_per_minute_capacity'
    )
      throw new TeamResumeRefusedError(CONNECTION_CAPACITY_MESSAGE);
  }

  /** 上限を上げられるのは利用者だけなので、Leader や担当の道具では、上限で止まった作業を続けられない。 */
  private assertAgentMayResume(executionId: string): void {
    const execution = this.persistence.getTeamExecution(executionId);
    const stop = this.persistence.getTeamLimitStop(execution, this.limitView(execution.teamId));
    if (stop !== null)
      throw new TeamResumeRefusedError(
        stop.kind === 'repeat' ? REPEAT_NEEDS_USER_MESSAGE : LIMIT_NEEDS_USER_MESSAGE,
      );
  }

  /** 使う量の上限で始められないと分かっている作業を、待ち行列に戻さない。 */
  private assertBudgetRoom(execution: TeamExecutionRecord): void {
    try {
      this.reserveExecutionBudget(execution).release();
    } catch (error) {
      if (error instanceof TeamBudgetExceededError)
        throw new TeamResumeRefusedError(this.budgetExceededMessage(execution.teamId));
      throw error;
    }
  }

  /** 1 件の上限ではなく、Team の合計の上限で始められなかったか。 */
  private isTeamBudgetExceeded(error: unknown): boolean {
    return error instanceof TeamBudgetExceededError && error.scope === 'team';
  }

  private budgetExceededMessage(teamId: string): string {
    return teamLimitRule(this.persistence.getTeam(teamId).budget) === 2
      ? LIMIT_REACHED_MESSAGE
      : BUDGET_EXCEEDED_MESSAGE;
  }

  private reserveExecutionBudget(execution: TeamExecutionRecord): TeamExecutionBudgetScope {
    return this.reserveBudget(
      execution.teamId,
      execution.assigneeAgentId,
      teamExecutionPurpose(execution.id),
    );
  }

  private reserveBudget(
    teamId: string,
    workerId: string,
    purpose: string,
  ): TeamExecutionBudgetScope {
    // DB にあるのは終わった分だけ。動いている担当の分も足して、合計の上限を確かめる。
    const view = this.limitView(teamId);
    const kind = view.reached(null);
    if (kind !== null) {
      const { limit, used } = view.level(null, kind);
      throw new TeamBudgetExceededError({
        scope: 'team',
        kind,
        cap: limit,
        committed: used,
        reserved: 0,
        requested: TEAM_EXECUTION_ESTIMATE[kind],
      });
    }
    return reserveTeamExecutionBudget(this.persistence, {
      teamId,
      workerId,
      purpose,
      now: () => this.isoNow(),
    });
  }

  /**
   * 担当を動かす前に止まった作業の理由を、画面の担当と、頼んだ Agent への報告の両方に残す。状態だけを
   * 変えると、Leader は報告を待ち続け、理由も分からない。状態を変えた後に 1 回だけ呼ぶ。人に見せる
   * 日本語の理由が `cause` にあればそれを、無ければ `fallback` を使い、使った方を返す。
   */
  private reportExecutionNotStarted(
    executionId: string,
    fallback: string,
    cause?: unknown,
  ): string {
    const detail = cause instanceof Error ? cause.message.slice(0, 2_000) : '';
    const execution = this.persistence.getTeamExecution(executionId);
    const message =
      cause instanceof TeamBudgetExceededError
        ? this.budgetExceededMessage(execution.teamId)
        : /[ぁ-んァ-ヶ]/u.test(detail)
          ? detail
          : fallback;
    const agents = this.persistence.getTeamSnapshot(execution.teamId).agents;
    const worker = agents.find(({ id }) => id === execution.assigneeAgentId);
    const requester = agents.find(({ id }) => id === execution.createdByAgentId);
    this.persistence.setWorkerCurrentActivity(execution.assigneeAgentId, message, this.isoNow());
    if (worker === undefined || requester === undefined) return message;
    this.persistWorkerResult(
      execution.teamId,
      worker,
      requester,
      notStartedCompletion(
        execution.state === 'waiting_resume' ? `${message}（再開待ち）` : message,
        detail,
      ),
      execution.id,
    );
    return message;
  }

  async resumeExecutionIntegration(
    taskId: string,
    executionId: string,
    requesterAgentId: string | null = null,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamDetail> {
    const guard = this.requesterGuard(taskId, requesterAgentId, contextOwner);
    return this.enqueueResume(taskId, executionId, guard, async (assertRequester) => {
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null) throw new Error('Team not found');
      const execution = this.persistence.getTeamExecution(executionId);
      if (execution.teamId !== team.id || execution.state !== 'waiting_resume')
        throw new Error('Team execution is not waiting to resume');
      if (this.persistence.getTeamMissionForExecution(execution.id) !== null)
        throw new Error('Mission integration must be resumed through its Mission');
      const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
      const completion = this.persistence.getTeamExecutionIsolationCompletion(execution.id);
      if (
        isolation === null ||
        completion === null ||
        (isolation.phase !== 'completed' &&
          isolation.phase !== 'waiting_integration' &&
          (isolation.phase !== 'waiting_resume' || isolation.resumeKind !== 'integration'))
      )
        throw new Error('Team execution has no resumable integration');
      await this.verifyWorkspace?.(taskId);
      assertRequester();
      if (this.persistence.getTeamExecution(execution.id).state !== 'waiting_resume')
        throw new Error('Team execution is not waiting to resume');
      if (this.persistence.getTeamTask(completion.teamTaskId).status === 'blocked')
        this.persistence.transitionTeamTask(completion.teamTaskId, 'running', this.isoNow());
      try {
        const finalized = ['completed', 'waiting_integration'].includes(isolation.phase)
          ? isolation
          : (
              await this.finalizeIsolation({
                isolation,
                agentId: completion.agentId,
                teamTaskId: completion.teamTaskId,
                missionId: null,
                stepOrdinal: 1,
              })
            ).isolation;
        const report = workerReportSchema.parse({
          ...completion.report,
          changedFiles: this.isolationChangedFiles(finalized),
        });
        this.persistence.saveTeamExecutionIsolationCompletion({
          ...completion,
          report,
          now: this.isoNow(),
        });
        const integrated =
          finalized.phase === 'completed'
            ? await this.revalidateIntegratedIsolation(finalized)
            : await this.queueIsolationIntegration(finalized);
        this.persistence.completeTeamTaskWithReport({
          teamTaskId: completion.teamTaskId,
          agentId: completion.agentId,
          report,
          doneEvidence: completion.doneEvidence,
          now: this.isoNow(),
        });
        if (this.persistence.getTeamAttempt(completion.attemptId).state === 'running')
          this.persistence.transitionTeamAttempt({
            attemptId: completion.attemptId,
            to: 'completed',
            now: this.isoNow(),
          });
        this.persistence.transitionTeamExecution({
          executionId: execution.id,
          to: 'completed',
          now: this.isoNow(),
        });
        this.reportResumedIntegration(team.id, execution.id, completion.attemptId, report);
        // A cleanup it could not record keeps the completion for the startup recovery (issue #569).
        if (await this.cleanupIntegratedExecutionIsolation(integrated, completion.agentId))
          this.persistence.deleteTeamExecutionIsolationCompletion(execution.id);
        const worker = this.persistence
          .getTeamSnapshot(team.id)
          .agents.find(({ id }) => id === completion.agentId);
        if (worker?.state === 'waiting') this.persistence.transitionWorkerState(worker.id, 'done');
        this.persistence.setWorkerCurrentActivity(completion.agentId, null, this.isoNow());
        this.finalizeTeamIfWorkersTerminal(team.id);
        this.emit(taskId, team.id);
        return this.detail(team.id);
      } catch (error) {
        if (this.persistence.getTeamTask(completion.teamTaskId).status === 'running')
          this.persistence.transitionTeamTask(completion.teamTaskId, 'blocked', this.isoNow());
        this.emit(taskId, team.id);
        throw error;
      }
    });
  }

  /**
   * Worktrees this Task's Team Workers left on disk (issue #544): every repository an execution
   * isolation recorded as `quarantined`. Automatic reclaim keeps these on purpose (changed work, a
   * stop Main could not confirm, a record from before #537, a Graph Mission step, or an integrated
   * worktree whose cleanup failed), so only the user can discard one. Reads only; the discard checks
   * the same rule again.
   */
  async listRetainedWorktrees(
    taskId: string,
    cursor?: TeamRetainedWorktreeCursor,
  ): Promise<TeamRetainedWorktreeList> {
    const parsed = teamRetainedWorktreeListInputSchema.safeParse({ taskId, cursor });
    if (!parsed.success)
      throw new RetainedWorktreeError('一覧の続きが無効です。一覧を更新してください。');
    const team = this.persistence.getTeamByTask(taskId);
    if (cursor !== undefined && cursor.teamId !== team?.id)
      throw new RetainedWorktreeError('別のTeamの一覧は読み込めません。一覧を更新してください。');
    if (team === null) return { worktrees: [], total: 0, nextCursor: null };
    const candidates = this.persistence.listTeamExecutions(team.id).flatMap((execution) => {
      const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
      return isolation === null
        ? []
        : isolation.repositories
            .filter((repository) => repository.state === 'quarantined')
            .map((repository) => ({
              taskId,
              teamId: team.id,
              assignedAt: execution.assignedAt,
              executionId: execution.id,
              repositoryOrdinal: repository.ordinal,
              execution,
              isolation,
              repository,
            }));
    });
    const page = retainedWorktreePage(candidates, cursor ?? null);
    const agents = this.persistence.getTeamSnapshot(team.id).agents;
    const worktrees: TeamRetainedWorktree[] = [];
    const lockCandidates: {
      key: string;
      repoPath: string;
      worktreePath: string;
      input: Parameters<WorkerWorktreeManager['discard']>[0];
    }[] = [];
    for (const { execution, isolation, repository } of page.items) {
      if (this.retainedWorktreeBlockedReason(execution, isolation, repository) !== null) continue;
      lockCandidates.push({
        key: isolationWorktreeId(execution.id, repository.ordinal),
        repoPath: repository.repoPath,
        worktreePath: repository.worktreePath,
        input: {
          agentId: execution.assigneeAgentId,
          worktreeId: isolationWorktreeId(execution.id, repository.ordinal),
          repoPath: repository.repoPath,
          path: repository.worktreePath,
        },
      });
    }
    const observed =
      (await this.worktreeManager?.observeRetainedWorktreeLocks(
        lockCandidates.map(({ input }) => input),
      )) ?? [];
    const locks = new Map(
      lockCandidates.map(
        (candidate, index) =>
          [
            candidate.key,
            {
              repoPath: candidate.repoPath,
              worktreePath: candidate.worktreePath,
              state: observed[index] ?? 'unknown',
            },
          ] as const,
      ),
    );
    let integrationChanged = false;
    for (const { execution, repository } of page.items) {
      const checked = await this.retainedWorktreeIntegration(execution.id, repository);
      if (checked.changed) integrationChanged = true;
      const submodules = await this.retainedWorktreeSubmodules(execution, repository);
      const existsOnDisk = await pathPresent(repository.worktreePath);
      const latestExecution = this.persistence.getTeamExecution(execution.id);
      const latestIsolation = this.persistence.getTeamExecutionIsolation(execution.id);
      const latestRepository = latestIsolation?.repositories.find(
        ({ ordinal }) => ordinal === repository.ordinal,
      );
      if (latestIsolation === null || latestRepository?.state !== 'quarantined') continue;
      const sameTarget =
        latestExecution.assigneeAgentId === execution.assigneeAgentId &&
        latestRepository.repoPath === repository.repoPath &&
        latestRepository.worktreePath === repository.worktreePath &&
        latestRepository.integratedHead === repository.integratedHead;
      if (!sameTarget) continue;
      const staticReason = this.retainedWorktreeBlockedReason(
        latestExecution,
        latestIsolation,
        latestRepository,
      );
      const lock = locks.get(isolationWorktreeId(execution.id, repository.ordinal));
      const lockState =
        lock?.repoPath === latestRepository.repoPath &&
        lock.worktreePath === latestRepository.worktreePath
          ? lock.state
          : 'unknown';
      const blockedReason =
        staticReason ??
        (lockState === 'locked'
          ? 'このworktreeはGitでロックされているため破棄できません。ロックを解除した後に一覧を更新してください。'
          : lockState === 'unknown'
            ? 'Gitのロック状態を確認できないため、ここからは破棄できません。一覧を更新して確認してください。'
            : null);
      const role =
        agents.find(({ id }) => id === latestExecution.assigneeAgentId)?.role.trim() ?? '';
      worktrees.push({
        executionId: execution.id,
        repositoryOrdinal: repository.ordinal,
        agentId: latestExecution.assigneeAgentId,
        role: role === '' ? 'Worker' : role.slice(0, 200),
        repoPath: latestRepository.repoPath,
        worktreePath: latestRepository.worktreePath,
        baseHead: latestRepository.baseHead,
        workerHead: latestRepository.workerHead,
        integratedHead: latestRepository.integratedHead,
        integration: checked.integration,
        submodules,
        changedFileCount: latestRepository.changedFiles.length,
        reason: latestIsolation.reason,
        executionState: latestExecution.state,
        existsOnDisk,
        discardable: blockedReason === null,
        blockedReason,
      });
    }
    // The Worker card shows the same result (issue #579), so publish the Team when it changed.
    if (integrationChanged) this.emit(taskId, team.id);
    const currentTotal = this.persistence
      .listTeamExecutions(team.id)
      .reduce(
        (count, execution) =>
          count +
          (this.persistence
            .getTeamExecutionIsolation(execution.id)
            ?.repositories.filter(({ state }) => state === 'quarantined').length ?? 0),
        0,
      );
    return teamRetainedWorktreeListSchema.parse({
      worktrees,
      total: currentTotal,
      nextCursor: page.nextCursor,
    });
  }

  /** What a retained worktree holds now, read from Git without changing it (issue #544). */
  async inspectRetainedWorktree(
    taskId: string,
    executionId: string,
    repositoryOrdinal: number,
  ): Promise<TeamRetainedWorktreeInspection> {
    const { execution, repository } = this.retainedWorktreeTarget(
      taskId,
      executionId,
      repositoryOrdinal,
    );
    const { manager } = await this.retainedWorktreeFolder(execution, repository);
    const inspection = await retainedWorktreeGit('中身を確認できませんでした', () =>
      manager.inspectChanges({
        agentId: execution.assigneeAgentId,
        worktreeId: isolationWorktreeId(execution.id, repository.ordinal),
        repoPath: repository.repoPath,
        path: repository.worktreePath,
        baseHead: repository.baseHead,
        limit: TEAM_RETAINED_WORKTREE_INSPECTION_LIMIT,
      }),
    );
    return teamRetainedWorktreeInspectionSchema.parse({
      executionId: execution.id,
      repositoryOrdinal: repository.ordinal,
      ...inspection,
    });
  }

  /**
   * Hands `openFolder` the retained worktree's directory, and only when it is the directory Sprint
   * Coder created for that repository and is still on disk (issue #544). Main owns the OS call.
   */
  async openRetainedWorktree(
    taskId: string,
    executionId: string,
    repositoryOrdinal: number,
    openFolder: (path: string) => Promise<void>,
  ): Promise<void> {
    const { execution, repository } = this.retainedWorktreeTarget(
      taskId,
      executionId,
      repositoryOrdinal,
    );
    await openFolder((await this.retainedWorktreeFolder(execution, repository)).folder);
  }

  /**
   * Deletes a retained worktree with every change in it, once the user confirmed it (issue #544).
   * Inside the Task queue the rule is checked again right before Git, whatever the list showed, and
   * only that repository is then recorded as `cleaned`: the isolation keeps its phase and reason.
   */
  async discardRetainedWorktree(
    taskId: string,
    executionId: string,
    repositoryOrdinal: number,
  ): Promise<TeamRetainedWorktreeList> {
    return this.enqueue(taskId, async () => {
      const { team, execution, isolation, repository } = this.retainedWorktreeTarget(
        taskId,
        executionId,
        repositoryOrdinal,
      );
      const manager = this.worktreeManager;
      const blockedReason = this.retainedWorktreeBlockedReason(execution, isolation, repository);
      if (blockedReason !== null || manager === undefined)
        throw new RetainedWorktreeError(blockedReason ?? RETAINED_WORKTREE_UNMANAGED);
      const result = await retainedWorktreeGit('worktreeを破棄できませんでした', () =>
        manager.discard({
          agentId: execution.assigneeAgentId,
          worktreeId: isolationWorktreeId(execution.id, repository.ordinal),
          repoPath: repository.repoPath,
          path: repository.worktreePath,
        }),
      );
      if (result.outcome !== 'removed')
        throw new RetainedWorktreeError(
          'worktreeのファイルが使用中のため破棄できませんでした。このフォルダーを開いているエディタやターミナルを閉じてから、もう一度お試しください。',
          true,
        );
      // Re-read after the Git await, so a concurrent update to this isolation is not reverted. An
      // automatic reclaim that removed and recorded the same worktree meanwhile leaves it `cleaned`,
      // which is what this discard wanted too, so that is a success and nothing is written.
      const latest = this.persistence.getTeamExecutionIsolation(execution.id);
      const latestRepository = latest?.repositories.find(
        ({ ordinal }) => ordinal === repository.ordinal,
      );
      if (latest !== null && latestRepository?.state === 'quarantined')
        this.updateExecutionIsolation({
          executionId: execution.id,
          phase: latest.phase,
          repositories: replaceIsolationRepository(latest.repositories, repository.ordinal, {
            ...latestRepository,
            state: 'cleaned',
          }),
          now: this.isoNow(),
        });
      this.diagnostic?.({
        event: 'team.worktree.discarded',
        taskId,
        teamId: team.id,
        workerId: execution.assigneeAgentId,
        status: 'cleaned',
      });
      this.emit(taskId, team.id);
      return this.listRetainedWorktrees(taskId);
    });
  }

  private retainedWorktreeTarget(
    taskId: string,
    executionId: string,
    repositoryOrdinal: number,
  ): {
    team: NonNullable<ReturnType<PersistenceClient['getTeamByTask']>>;
    execution: TeamExecutionRecord;
    isolation: TeamExecutionIsolationRecord;
    repository: TeamExecutionIsolation['repositories'][number];
  } {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) throw new Error('Team not found');
    const execution = this.persistence.getTeamExecution(executionId);
    if (execution.teamId !== team.id) throw new Error('Team execution does not belong to Task');
    const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
    const repository = isolation?.repositories.find(({ ordinal }) => ordinal === repositoryOrdinal);
    if (isolation === null || repository?.state !== 'quarantined')
      throw new RetainedWorktreeError('このworktreeはもう残っていません。一覧を更新してください。');
    return { team, execution, isolation, repository };
  }

  /** The one rule both the list and the discard read (issue #544). Synchronous, so the discard
   * checks it with nothing in between it and Git. */
  private retainedWorktreeBlockedReason(
    execution: TeamExecutionRecord,
    isolation: TeamExecutionIsolationRecord,
    repository: TeamExecutionIsolation['repositories'][number],
  ): string | null {
    const mission = this.persistence.getTeamMissionForExecution(execution.id);
    return retainedWorktreeBlockedReason({
      managerAvailable: this.worktreeManager !== undefined,
      owned:
        this.worktreeManager?.ownsWorktreePath(
          isolationWorktreeId(execution.id, repository.ordinal),
          repository.worktreePath,
        ) === true,
      executionState: execution.state,
      isolationPhase: isolation.phase,
      resumeKind: isolation.resumeKind,
      graphMissionState: mission?.mode === 'graph' ? mission.state : null,
      // A CLI Turn whose exit Main could not confirm may still be writing into this worktree.
      runtimeUnsettled:
        this.runtime.hasUnsettledTurn?.(execution.assigneeAgentId, execution.id) === true,
    });
  }

  /**
   * Whether a retained worktree's change is still in the Workspace. A recorded integrated commit is
   * checked against the repository's current history (read only): after a failed revalidation the
   * record keeps its integrated HEAD although the Workspace may no longer contain it, and such a
   * worktree may then hold the only copy of the change.
   *
   * The result is recorded for the Team detail, which shows the latest check on the Worker card
   * (issue #579); `changed` says whether this check changed what the card shows. A check that
   * started before one already recorded, but finished after it, does not replace it.
   */
  private async retainedWorktreeIntegration(
    executionId: string,
    repository: TeamExecutionIsolation['repositories'][number],
  ): Promise<{ integration: TeamRetainedWorktree['integration']; changed: boolean }> {
    const { integratedHead } = repository;
    if (integratedHead === null) return { integration: 'none', changed: false };
    const seq = ++this.retainedWorktreeIntegrationSeq;
    let contained = false;
    try {
      contained =
        (await this.worktreeManager?.headContains(repository.repoPath, integratedHead)) === true;
    } catch {
      // Git could not tell, which never counts as integrated.
    }
    const integration = contained ? 'confirmed' : 'unconfirmed';
    const key = isolationWorktreeId(executionId, repository.ordinal);
    const recorded = this.retainedWorktreeIntegrations.get(key);
    if (recorded !== undefined && recorded.seq > seq) return { integration, changed: false };
    this.retainedWorktreeIntegrations.set(key, { integratedHead, integration, seq });
    return {
      integration,
      changed: recorded?.integratedHead !== integratedHead || recorded.integration !== integration,
    };
  }

  /**
   * What the Worker card is told about each retained worktree that recorded an integration
   * (issue #579): the latest check, whether the retained worktree list or this made it. Building
   * the Team detail never waits on Git: a repository not checked yet for the integrated HEAD it
   * records now is left out and checked once in the background, and the Team is published again
   * when that changes what the card shows. Null when no repository is such a worktree.
   */
  private retainedWorktreeIntegrationSummary(
    taskId: string,
    teamId: string,
    executionId: string,
    isolation: TeamExecutionIsolation | null,
  ): { repositoryOrdinal: number; integration: 'confirmed' | 'unconfirmed' }[] | null {
    const retained = (isolation?.repositories ?? []).filter(
      ({ state, integratedHead }) => state === 'quarantined' && integratedHead !== null,
    );
    if (retained.length === 0) return null;
    const checked: { repositoryOrdinal: number; integration: 'confirmed' | 'unconfirmed' }[] = [];
    for (const repository of retained) {
      const key = isolationWorktreeId(executionId, repository.ordinal);
      const recorded = this.retainedWorktreeIntegrations.get(key);
      if (recorded?.integratedHead === repository.integratedHead) {
        checked.push({ repositoryOrdinal: repository.ordinal, integration: recorded.integration });
        continue;
      }
      if (this.retainedWorktreeIntegrationChecks.has(key)) continue;
      this.retainedWorktreeIntegrationChecks.add(key);
      void this.retainedWorktreeIntegration(executionId, repository).then(({ changed }) => {
        this.retainedWorktreeIntegrationChecks.delete(key);
        if (!changed) return;
        try {
          this.emit(taskId, teamId);
        } catch {
          // The Team is gone, so no card shows the result.
        }
      });
    }
    return checked;
  }

  /**
   * Whether a retained worktree on disk holds a submodule, read only (issue #544). The automatic
   * cleanup keeps such a worktree, and its integrated gitlink may point at a commit only its
   * submodule store holds, so the discard confirmation must not call it safely integrated. Without
   * a worktree manager Main cannot tell, and says there may be one.
   */
  private async retainedWorktreeSubmodules(
    execution: TeamExecutionRecord,
    repository: TeamExecutionIsolation['repositories'][number],
  ): Promise<boolean> {
    return (
      (await this.worktreeManager?.hasSubmodules({
        agentId: execution.assigneeAgentId,
        worktreeId: isolationWorktreeId(execution.id, repository.ordinal),
        repoPath: repository.repoPath,
        path: repository.worktreePath,
      })) ?? true
    );
  }

  /** The retained worktree's own directory, refused unless Sprint Coder created it and it exists. */
  private async retainedWorktreeFolder(
    execution: TeamExecutionRecord,
    repository: TeamExecutionIsolation['repositories'][number],
  ): Promise<{ manager: WorkerWorktreeManager; folder: string }> {
    const manager = this.worktreeManager;
    if (manager === undefined) throw new RetainedWorktreeError(RETAINED_WORKTREE_UNMANAGED);
    const worktreeId = isolationWorktreeId(execution.id, repository.ordinal);
    if (!manager.ownsWorktreePath(worktreeId, repository.worktreePath))
      throw new RetainedWorktreeError(
        '記録されたパスがSprint Coderの作ったworktreeの場所と一致しないため、開けません。',
      );
    const folder = await retainedWorktreeGit('worktreeを確認できませんでした', () =>
      manager.locateOwnedWorktree({
        agentId: execution.assigneeAgentId,
        worktreeId,
        repoPath: repository.repoPath,
        path: repository.worktreePath,
      }),
    );
    if (folder === null)
      throw new RetainedWorktreeError('このworktreeのフォルダーはもうディスクにありません。');
    return { manager, folder };
  }

  private async assignTaskWithAuthority(
    input: TeamSendMessageInput & {
      doneCriteria: readonly string[];
      accessMode?: TeamExecutionAccess;
      expectedMinutes?: number;
      dependsOn?: readonly TeamDependencyInput[];
      exclusive?: TeamExclusiveResource;
      reviewOfExecutionId?: string;
      revisedApproach?: string;
    },
    requesterAgentId: string | null,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamExecutionSubmission> {
    const assertRequester = this.requesterGuard(input.taskId, requesterAgentId, contextOwner);
    return this.enqueueNewWork(input.taskId, assertRequester, () =>
      this.admitAssignment(input, requesterAgentId, contextOwner, assertRequester, () =>
        this.requireWorkspaceWriteEligibility(input.taskId),
      ),
    );
  }

  /** One assignment's checks and records. Runs only inside the Team's queue. */
  private async admitAssignment(
    input: TeamSendMessageInput & {
      doneCriteria: readonly string[];
      accessMode?: TeamExecutionAccess;
      expectedMinutes?: number;
      dependsOn?: readonly TeamDependencyInput[];
      exclusive?: TeamExclusiveResource;
      reviewOfExecutionId?: string;
      revisedApproach?: string;
    },
    requesterAgentId: string | null,
    contextOwner: TeamContextOwner | undefined,
    assertRequester: () => void,
    requireWriteEligibility: () => Promise<unknown>,
    refusedRepeats: Set<string> = new Set(),
  ): Promise<TeamExecutionSubmission> {
    const team = this.persistence.getTeamByTask(input.taskId);
    if (team === null || team.state !== 'active') throw new Error('Team must be active');
    const snapshot = this.persistence.getTeamSnapshot(team.id);
    const requester = snapshot.agents.find(
      ({ id }) => id === (requesterAgentId ?? team.leaderAgentId),
    );
    const worker = snapshot.agents.find(
      ({ id, kind }) => id === input.targetAgentId && kind === 'worker',
    );
    if (requester === undefined || worker === undefined) throw new Error('Worker not found');
    if (requesterAgentId !== null) {
      if (!requester.canDelegate || requester.managerPolicy === null)
        throw new Error('Only a Manager may assign child executions');
      if (worker.parentAgentId !== requester.id)
        throw new Error('Manager may only assign executions to direct child Agents');
    }
    if (!['ready', 'waiting'].includes(worker.state)) throw new Error('Worker is not ready');
    if ((input.accessMode ?? 'read-only') === 'workspace-write') {
      if (worker.writeCapable !== true)
        throw new Error('workspace-write execution requires a write-capable Worker');
      await requireWriteEligibility();
    }
    if (input.exclusive !== undefined && worker.canDelegate)
      throw new Error(TEAM_EXCLUSIVE_MANAGER_MESSAGE);
    assertRequester();
    const executions = this.persistence.listTeamExecutions(team.id);
    if (
      executions.some(
        (execution) =>
          execution.assigneeAgentId === worker.id &&
          !['completed', 'failed', 'canceled'].includes(execution.state),
      )
    )
      throw new Error('Worker already has a pending execution');
    if (input.dependsOn !== undefined) {
      const ancestors = new Set<string>();
      for (
        let id: string | null = requester.id;
        id !== null && id !== team.leaderAgentId && !ancestors.has(id);
        id = snapshot.agents.find((agent) => agent.id === id)?.parentAgentId ?? null
      )
        ancestors.add(id);
      checkTeamDependencies(
        input.dependsOn,
        executions,
        ancestors,
        ancestors.size === 0 ? new Map() : this.persistence.getTeamDependencyViews(team.id),
        ({ id, assigneeAgentId }) => {
          // Manager が別の仕事で頼んだ部下の報告までは待ちに数えない。
          if (!snapshot.agents.find((agent) => agent.id === assigneeAgentId)?.canDelegate)
            return [];
          const children: string[] = [];
          this.findManagerAssignment(team.id, assigneeAgentId, (child, running) => {
            if (running === id) children.push(child);
            return undefined;
          });
          return children;
        },
      );
    }

    if (input.revisedApproach === undefined && input.reviewOfExecutionId === undefined)
      this.assertNotRepeatingFailure(
        input.taskId,
        team.id,
        { instruction: input.content, doneCriteria: input.doneCriteria },
        refusedRepeats,
      );
    const revised =
      input.revisedApproach === undefined
        ? input.content
        : `${input.content}\n\n${TEAM_REVISED_APPROACH_MARK}${input.revisedApproach}`;
    // 検査の仕事には、結果の書き方と対象の指示を足す。対象の確認は、仕事を作る DB 処理の中でする。
    const content =
      input.reviewOfExecutionId === undefined
        ? revised
        : revised +
          teamReviewInstruction(
            this.persistence.getTeamExecution(input.reviewOfExecutionId).instruction.content,
          );
    const now = this.isoNow();
    const execution = this.persistence.createTeamExecution({
      teamId: team.id,
      assigneeAgentId: worker.id,
      createdByAgentId: requester.id,
      instruction: content,
      accessMode: input.accessMode ?? 'read-only',
      ...(input.expectedMinutes === undefined ? {} : { expectedMinutes: input.expectedMinutes }),
      ...(input.dependsOn === undefined ? {} : { dependencies: input.dependsOn }),
      ...(input.exclusive === undefined ? {} : { exclusive: input.exclusive }),
      ...(input.reviewOfExecutionId === undefined
        ? {}
        : { reviewOfExecutionId: input.reviewOfExecutionId }),
      now,
      ...(contextOwner === undefined ? {} : { contextOwner }),
    });
    const message = this.persistence.createTeamMessage({
      teamId: team.id,
      sourceAgentId: requester.id,
      targetAgentId: worker.id,
      content,
      executionId: execution.id,
    });
    const teamTask = this.persistence.createTeamTask({
      teamId: team.id,
      messageId: message.id,
      assigneeAgentId: worker.id,
      createdByAgentId: requester.id,
      description: content,
      doneCriteria: input.doneCriteria,
      now,
    });
    this.persistence.createTeamDelivery({ messageId: message.id, now });
    const queued = this.persistence.transitionTeamExecution({
      executionId: execution.id,
      to: 'queued',
      now,
      queueReason: 'global_concurrency',
    });
    this.diagnostic?.({
      event: 'team.execution.queued',
      taskId: input.taskId,
      teamId: team.id,
      workerId: worker.id,
      status: 'queued',
    });
    this.scheduleExecution({
      taskId: input.taskId,
      teamId: team.id,
      teamLimit: team.policy.maxConcurrentExecutions,
      leaderId: requester.id,
      workerId: worker.id,
      messageId: message.id,
      messageSeq: message.seq,
      teamTaskId: teamTask.id,
      executionId: execution.id,
      doneCriteria: input.doneCriteria,
      // Issue #854: never refused for pace. The Scheduler counts the assignment when it starts,
      // and one beyond the Team's pace waits queued until the window has room.
      paceKey: team.id,
    });
    this.emit(input.taskId, team.id);
    return { executionId: queued.id, state: queued.state };
  }

  async steerExecution(
    taskId: string,
    executionId: string,
    instruction: string,
    requesterAgentId: string | null = null,
    accessCeiling: TeamExecutionAccess = 'read-only',
    contextOwner?: TeamContextOwner,
  ): Promise<TeamExecutionSubmission> {
    const assertRequester = this.requesterGuard(taskId, requesterAgentId, contextOwner);
    return this.enqueue(taskId, async () => {
      assertRequester();
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null) throw new Error('Team not found');
      const execution = this.persistence.getTeamExecution(executionId);
      if (execution.teamId !== team.id) throw new Error('Execution does not belong to Task Team');
      if (this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph')
        throw new Error('Graph Mission changes require agreement');
      if (requesterAgentId !== null && execution.createdByAgentId !== requesterAgentId)
        throw new Error('Manager may only steer executions it assigned');
      if (
        requesterAgentId !== null &&
        accessCeiling === 'read-only' &&
        execution.accessMode === 'workspace-write'
      )
        throw new Error('read-only execution cannot steer a workspace-write execution');
      this.assertManagerGraphScope(
        team.id,
        requesterAgentId,
        execution.accessMode === 'workspace-write' ? [execution.id] : [],
      );
      if (execution.state === 'running')
        return this.interruptRunningExecution(execution, 'steer', instruction);
      if (
        execution.state === 'waiting_rate_limit' &&
        this.persistence
          .listTeamAttempts(execution.id)
          .some((attempt) => attempt.state === 'waiting_rate_limit')
      )
        throw new Error('A rate-limited attempt cannot be steered until it resumes');
      if (execution.state === 'waiting_resume')
        throw new Error('An execution waiting to resume cannot be steered');
      const revised = this.persistence.reviseQueuedTeamExecution({
        executionId,
        createdByAgentId: execution.createdByAgentId,
        instruction,
        now: this.isoNow(),
      });
      this.emit(taskId, team.id);
      return { executionId: revised.id, state: revised.state };
    });
  }

  async cancelExecution(
    taskId: string,
    executionId: string,
    requesterAgentId: string | null = null,
    contextOwner?: TeamContextOwner,
  ): Promise<TeamExecutionSubmission> {
    // Leader の停止は、動いている担当を止めない。先に頼まれていた取り消しも、停止の後には効かせない。
    // Manager の取り消しは、その Manager を止めている間も断らない。
    const assertLeaderRuns = this.requesterGuard(taskId, null, contextOwner);
    return this.enqueue(taskId, async () => {
      assertLeaderRuns();
      const team = this.persistence.getTeamByTask(taskId);
      if (team === null) throw new Error('Team not found');
      const execution = this.persistence.getTeamExecution(executionId);
      if (execution.teamId !== team.id) throw new Error('Execution does not belong to Task Team');
      if (requesterAgentId !== null && execution.createdByAgentId !== requesterAgentId)
        throw new Error('Manager may only cancel executions it assigned');
      if (this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph')
        return this.cancelGraphExecution(execution);
      if (execution.state === 'running')
        return this.interruptRunningExecution(execution, 'cancel', null);
      if (execution.state === 'waiting_resume') {
        const canceled = await this.cancelWaitingExecution(execution);
        this.cancelMissionRemainder(execution.id);
        this.emit(taskId, team.id);
        return { executionId: canceled.id, state: canceled.state };
      }
      if (!this.executionScheduler.cancelQueued(execution.id))
        throw new Error('Execution is not queued or running');
      const canceled = await this.cancelWaitingExecution(execution);
      this.cancelMissionRemainder(execution.id);
      this.emit(taskId, team.id);
      return { executionId: canceled.id, state: canceled.state };
    });
  }

  private async cancelGraphExecution(
    execution: ReturnType<PersistenceClient['getTeamExecution']>,
  ): Promise<TeamExecutionSubmission> {
    const mission = this.persistence.getTeamMissionForExecution(execution.id);
    if (!mission || mission.mode !== 'graph') throw new Error('Graph execution required');
    if (execution.state === 'running')
      return this.interruptRunningExecution(execution, 'cancel', null);
    const liveOwners = () =>
      this.persistence
        .listGraphResourceReservations(mission.id)
        .filter((owner) => owner.executionId === execution.id && owner.state !== 'released');
    let owners = liveOwners();
    if (
      owners.some((owner) => this.persistence.getGraphIntegrationHold(owner.id)?.integrationActive)
    )
      throw new Error('Graph integration stop is unconfirmed');
    let stopped = true;
    if (owners.some((owner) => owner.attemptId !== null)) {
      await this.runtime.stop(execution.assigneeAgentId);
      stopped = this.graphWorkerStopConfirmed(execution.assigneeAgentId, execution.id);
      // 待つ間に、重なった停止が先に片付けていることがある。
      const { id, state } = this.persistence.getTeamExecution(execution.id);
      if (this.isEnded(id)) return { executionId: id, state };
      owners = liveOwners();
    }
    this.executionScheduler.cancelQueued(execution.id);
    if (!stopped) {
      // Like a running step whose stop is unconfirmed, the step is not canceled: it waits to resume
      // and keeps its reservation until its Worker's exit is confirmed.
      // 利用者が止めた印を残す。上限で止まっていた工程でも、後の「上げて続ける」では動かさない。
      try {
        this.persistence.requestTeamAttemptStop(execution.id, this.isoNow());
      } catch {
        // 印を残せなくても、止めるのはやめない。
      }
      this.graphScheduledExecutions.delete(execution.id);
      const waiting = this.persistence.transitionTeamExecution({
        executionId: execution.id,
        to: 'waiting_resume',
        now: this.isoNow(),
      });
      this.executionScheduler.notifyReadinessChanged();
      this.emit(this.persistence.getTeam(execution.teamId).taskId, execution.teamId);
      return { executionId: waiting.id, state: waiting.state };
    }
    const canceled = this.persistence.cancelQueuedTeamExecution(execution.id, this.isoNow());
    for (const owner of owners)
      this.persistence.releaseGraphResources({
        reservationId: owner.id,
        executionId: execution.id,
        generation: owner.generation,
        confirmation:
          owner.attemptId === null
            ? { kind: 'not-dispatched' }
            : { kind: 'attempt-stopped', attemptId: owner.attemptId },
        now: this.isoNow(),
      });
    this.graphScheduledExecutions.delete(execution.id);
    this.executionScheduler.notifyReadinessChanged();
    this.emit(this.persistence.getTeam(execution.teamId).taskId, execution.teamId);
    return { executionId: canceled.id, state: canceled.state };
  }

  private async interruptRunningExecution(
    execution: ReturnType<PersistenceClient['getTeamExecution']>,
    kind: ExecutionInterruptionControl['kind'],
    instruction: string | null,
  ): Promise<TeamExecutionSubmission> {
    if (this.isFinalizing(execution.id))
      throw new Error('Execution is finalizing and can no longer be interrupted');
    // 利用者が止めようとして止め損ねた作業は、上限に届いても、続けられる形にしない。
    if (kind === 'limit' && this.isStopRequested(execution.id)) kind = 'cancel';
    const underway = this.executionInterruptions.get(execution.id);
    if (underway !== undefined && kind !== 'cancel')
      throw new Error('Execution interruption is already in progress');
    if (kind === 'cancel')
      try {
        this.persistence.requestTeamAttemptStop(execution.id, this.isoNow());
      } catch {
        // 印は、止め終わる前にアプリが閉じた時のための物。残せなくても、止めるのはやめない。
      }
    // 停止は、先に始まった方針の変更や上限の停止にも勝つ。担当はもう止めている所なので、その終わりを一緒に待つ。
    if (underway !== undefined) underway.kind = 'cancel';
    const control =
      underway ??
      this.beginInterruption(
        execution.id,
        kind,
        instruction,
        kind === 'limit' ? (this.workerRuns.get(execution.assigneeAgentId) ?? null) : null,
      );
    try {
      if (underway === undefined) await this.runtime.stop(execution.assigneeAgentId);
      const ended = new AbortController();
      try {
        return await Promise.race([
          control.settled,
          this.settleWithoutRun(execution, control, ended.signal),
        ]);
      } finally {
        ended.abort();
      }
    } catch (error) {
      this.executionInterruptions.delete(execution.id);
      control.reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  private beginInterruption(
    executionId: string,
    kind: ExecutionInterruptionControl['kind'],
    instruction: string | null,
    limitRun: WorkerRun | null = null,
  ): ExecutionInterruptionControl {
    let resolve!: (value: TeamExecutionSubmission) => void;
    let reject!: (error: Error) => void;
    const settled = new Promise<TeamExecutionSubmission>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    settled.catch(() => undefined);
    const control: ExecutionInterruptionControl = {
      kind,
      instruction,
      limitRun,
      settled,
      resolve,
      reject,
    };
    this.executionInterruptions.set(executionId, control);
    return control;
  }

  private isStopRequested(executionId: string): boolean {
    const latest = this.persistence.listTeamAttempts(executionId).at(-1);
    return latest !== undefined && this.persistence.isTeamAttemptStopRequested(latest.id);
  }

  /**
   * 止めるよう頼まれたのに停止を確かめられなかった担当が、後から失敗して終わった。続けられる「再開待ち」に
   * 戻さず、いつもの停止と同じ道で取り消す。
   */
  private adoptRequestedStop(executionId: string, attemptId: string | null): void {
    if (
      attemptId !== null &&
      !this.executionInterruptions.has(executionId) &&
      this.persistence.isTeamAttemptStopRequested(attemptId)
    )
      this.beginInterruption(executionId, 'cancel', null);
  }

  /**
   * 上限で止める途中の担当が、止まる前に自分で終わった。失敗していれば、上限の停止として続けられる形で
   * 残す。先に利用者が止めていれば、そちらの取り消しが勝つ。
   */
  private adoptLimitStop(run: WorkerRun, attemptId: string | null): void {
    if (run.executionId === null || run.stopReason === null) return;
    this.adoptRequestedStop(run.executionId, attemptId);
    if (!this.executionInterruptions.has(run.executionId))
      this.beginInterruption(run.executionId, 'limit', null, run);
  }

  /** 上限で止める前に、担当が作業を終えていた。その結果をそのまま使う。 */
  private dropLimitStop(executionId: string): void {
    const control = this.executionInterruptions.get(executionId);
    if (control?.kind !== 'limit') return;
    this.executionInterruptions.delete(executionId);
    control.resolve({ executionId, state: this.persistence.getTeamExecution(executionId).state });
  }

  /**
   * 担当は報告を終えていて、変更の取り込みと記録だけが残っているか。もう途中では止められない。記録が
   * 全部済むと、担当は `busy` でなくなる。
   */
  private isFinalizing(executionId: string): boolean {
    if (this.resumingIntegrations.has(executionId)) return true;
    if (!this.executionScheduler.snapshot().activeExecutionIds.includes(executionId)) return false;
    const { state, teamId, assigneeAgentId } = this.persistence.getTeamExecution(executionId);
    const recording =
      state === 'running' ||
      this.persistence
        .getTeamSnapshot(teamId)
        .agents.some((agent) => agent.id === assigneeAgentId && agent.state === 'busy');
    if (!recording) return false;
    const { messageId } = this.persistence.getTeamExecutionDispatch(executionId);
    return this.persistence.getTeamDelivery(messageId)?.state === 'acked';
  }

  /**
   * 「実行中」と記録されているのに、動かしている処理がもう無い作業を片付ける。ふだんは処理の終わりが停止を
   * 片付けるので、何もしない。無い処理を待つと、停止が返らず、その Team の操作が全部止まる。
   */
  private async settleWithoutRun(
    execution: TeamExecutionRecord,
    control: ExecutionInterruptionControl,
    signal: AbortSignal,
  ): Promise<never> {
    const pending = new Promise<never>(() => undefined);
    while (this.executionScheduler.snapshot().activeExecutionIds.includes(execution.id)) {
      try {
        await wait(ORPHANED_RUN_CHECK_MS, undefined, { signal, ref: false });
      } catch {
        return pending;
      }
    }
    if (this.executionInterruptions.get(execution.id) !== control) return pending;
    const dispatch = this.persistence.getTeamExecutionDispatch(execution.id);
    const attempt = this.persistence
      .listTeamAttempts(execution.id)
      .find(({ state }) => state === 'running');
    if (
      control.kind !== 'cancel' ||
      attempt === undefined ||
      this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph'
    )
      throw new Error('Execution is no longer running');
    this.handleRequestedInterruption({
      taskId: this.persistence.getTeam(execution.teamId).taskId,
      teamId: execution.teamId,
      leaderId: execution.createdByAgentId,
      workerId: execution.assigneeAgentId,
      messageId: dispatch.messageId,
      messageSeq: dispatch.messageSeq,
      teamTaskId: dispatch.teamTaskId,
      executionId: execution.id,
      doneCriteria: dispatch.doneCriteria,
      attemptId: attempt.id,
    });
    return pending;
  }

  private async executeLegacyTask(
    input: TeamSendMessageInput & { doneCriteria: readonly string[] },
    assertRequester: () => void,
  ): Promise<TeamMessageSummary> {
    // Keep direct calls serialized without holding the state queue needed by Worker callbacks.
    const previous = this.directQueues.get(input.taskId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.runDirectTask(input, assertRequester));
    this.directQueues.set(input.taskId, next);
    try {
      return await next;
    } finally {
      if (this.directQueues.get(input.taskId) === next) this.directQueues.delete(input.taskId);
    }
  }

  private async runDirectTask(
    input: TeamSendMessageInput & { doneCriteria: readonly string[] },
    assertRequester: () => void,
  ): Promise<TeamMessageSummary> {
    const context = await this.enqueueNewWork(input.taskId, assertRequester, async () => {
      // The Task Workspace handed over below is verified as an assignment's is, and before the Team
      // is read, so nothing below awaits between its checks and the Worker turning busy.
      await this.verifyWorkspace?.(input.taskId);
      assertRequester();
      const team = this.persistence.getTeamByTask(input.taskId);
      if (team === null || team.state !== 'active') throw new Error('Team must be active');
      const snapshot = this.persistence.getTeamSnapshot(team.id);
      const leader = snapshot.agents.find(({ kind }) => kind === 'leader');
      const worker = snapshot.agents.find(
        ({ id, kind }) => id === input.targetAgentId && kind === 'worker',
      );
      if (leader === undefined || worker === undefined) throw new Error('Worker not found');
      if (!['ready', 'waiting'].includes(worker.state)) throw new Error('Worker is not ready');
      if (this.isStopping(team.id, worker.id)) throw new TeamWorkStoppedError();
      if (
        this.persistence
          .listTeamExecutions(team.id)
          .some(
            (execution) =>
              execution.assigneeAgentId === worker.id &&
              !['completed', 'failed', 'canceled'].includes(execution.state),
          )
      )
        throw new Error('Worker has unfinished execution ownership');
      // A direct message has no execution whose access could let it write, so it runs as a
      // read-only assignment does: on the Task Workspace, by a Worker that may not write whatever
      // it was hired able to do. A runtime that reads only the root set and the Worker's
      // capability otherwise has no Workspace to read, or is asked to write
      // without one (issue #570). The stored Worker keeps its capability for later assignments.
      const workspaceSet = this.runtimeWorkspaceForTask(input.taskId);
      const readOnlyWorker = { ...worker, writeCapable: false };
      // A person's direct message to a Worker counts as a free-form message, not an assignment.
      this.assertMessageRateRoom(team.id);
      // 送れない依頼の文を、会話に残さない。
      if (this.teamLimitHold(team.id) !== null)
        throw new TeamResumeRefusedError(this.budgetExceededMessage(team.id));

      const message = this.persistence.createTeamMessage({
        teamId: team.id,
        sourceAgentId: leader.id,
        targetAgentId: worker.id,
        content: input.content,
      });
      this.recordMessage(team.id);
      const teamTask = this.persistence.createTeamTask({
        teamId: team.id,
        messageId: message.id,
        assigneeAgentId: worker.id,
        createdByAgentId: leader.id,
        description: input.content,
        doneCriteria: input.doneCriteria,
        now: this.isoNow(),
      });
      this.persistence.createTeamDelivery({ messageId: message.id, now: this.isoNow() });
      const budget = this.reserveBudget(team.id, worker.id, `worker-execution:${message.id}`);
      this.persistence.transitionWorkerState(worker.id, 'busy');
      this.persistence.setWorkerCurrentActivity(worker.id, input.content, this.isoNow());

      let cancel!: () => void;
      const canceled = new Promise<void>((resolve) => {
        cancel = resolve;
      });
      const owner: DirectOwner = {
        taskId: input.taskId,
        messageId: message.id,
        canceled,
        cancel,
        cancelled: false,
        settled: false,
        finishCancelled: () => {
          if (owner.settled) return;
          owner.settled = true;
          this.persistence.transitionTeamTask(teamTask.id, 'failed', this.isoNow());
          budget.release();
          this.directBudgetFreed(team.id);
          const delivery = this.persistence.getTeamDelivery(message.id);
          if (delivery !== null && !['failed', 'acked'].includes(delivery.state))
            this.persistence.transitionTeamDelivery({
              messageId: message.id,
              to: 'failed',
              now: this.isoNow(),
              error: 'Worker direct dispatch canceled',
            });
        },
      };
      this.directOwners.set(worker.id, owner);
      return {
        team,
        leader,
        worker,
        readOnlyWorker,
        workspaceSet,
        message,
        teamTask,
        budget,
        owner,
      };
    });
    const { team, leader, worker, readOnlyWorker, workspaceSet, message, teamTask, budget, owner } =
      context;
    try {
      // A direct message's only criterion is that the Worker reports back, which Main checks
      // itself, so the Worker is not asked to report it (issue #550).
      const dispatched = await this.dispatchWithRetry(
        team.id,
        leader,
        readOnlyWorker,
        message.id,
        message.seq,
        input.content,
        teamTask.id,
        [],
        undefined,
        undefined,
        undefined,
        'read-only',
        workspaceSet,
        budget,
      );
      return await this.enqueue(input.taskId, async () => {
        if (owner.cancelled || this.directOwners.get(worker.id) !== owner)
          throw new Error('Worker direct dispatch canceled');
        const confirmed = confirmWorkerReport(input.doneCriteria, dispatched.value);
        const completion = {
          ...dispatched,
          value: confirmed.completion,
          doneEvidence: confirmed.doneEvidence,
        };
        this.persistence.transitionTeamMessageState(message.id, 'delivered');
        this.persistence.transitionTeamDelivery({
          messageId: message.id,
          to: 'acked',
          now: this.isoNow(),
        });
        budget.settle(completion.usage);
        this.directBudgetFreed(team.id);
        this.persistWorkerResult(team.id, worker, leader, completion.value);
        const doneEvidence = completion.doneEvidence;
        const report = workerReportSchema.parse({
          status: completion.value.status === 'succeeded' ? 'completed' : 'failed',
          summary: completion.value.summary,
          findings: [],
          changedFiles: completion.value.artifacts.map((artifact) => artifact.reference),
          artifacts: completion.value.artifacts,
          verification: completion.value.verification,
          risks: completion.value.risks,
          nextActions: [],
          doneEvidence,
        });
        this.persistence.completeTeamTaskWithReport({
          teamTaskId: teamTask.id,
          agentId: worker.id,
          report,
          doneEvidence,
          now: this.isoNow(),
        });
        this.persistence.transitionWorkerState(
          worker.id,
          completion.value.status === 'succeeded' ? 'done' : 'failed',
        );
        this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
        this.finalizeTeamIfWorkersTerminal(team.id);
        this.emit(input.taskId, team.id);
        owner.settled = true;
        return this.messageSummary(team.id, message.id);
      });
    } catch (error) {
      const settleFailure = async (): Promise<void> => {
        if (owner.settled || !directRuntimeStopConfirmed(error)) return;
        // A returned stop only means the cancel request was accepted. While the CLI may still be
        // running, the Worker keeps its budget; `settleExitedDirectMessages` comes back here.
        if (this.runtime.hasUnsettledTurn?.(worker.id, message.id) === true) {
          owner.settleAfterExit = settleFailure;
          return;
        }
        const exitAwaited = owner.settleAfterExit !== undefined;
        delete owner.settleAfterExit;
        if (owner.cancelled) {
          // Still unsettled, so that stop was not confirmed. The exit awaited here now confirms it;
          // without one, only another stop can.
          if (!exitAwaited) return;
          owner.finishCancelled();
          const stopped = this.persistence
            .getTeamSnapshot(team.id)
            .agents.find(({ id }) => id === worker.id);
          if (stopped !== undefined && !['done', 'failed', 'stopped'].includes(stopped.state))
            this.persistence.transitionWorkerState(worker.id, 'stopped');
          this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
          if (this.directOwners.get(worker.id) === owner) this.directOwners.delete(worker.id);
          this.emit(input.taskId, team.id);
          return;
        }
        owner.settled = true;
        this.persistence.transitionTeamTask(teamTask.id, 'failed', this.isoNow());
        budget.release();
        this.directBudgetFreed(team.id);
        const current = this.persistence
          .getTeamSnapshot(team.id)
          .agents.find(({ id }) => id === worker.id);
        if (current?.state === 'busy') this.persistence.transitionWorkerState(worker.id, 'failed');
        this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
        this.finalizeTeamIfWorkersTerminal(team.id);
        const delivery = this.persistence.getTeamDelivery(message.id);
        if (delivery !== null && !['failed', 'acked'].includes(delivery.state))
          this.persistence.transitionTeamDelivery({
            messageId: message.id,
            to: 'failed',
            now: this.isoNow(),
            error: error instanceof Error ? error.message : 'worker failure',
          });
        if (this.directOwners.get(worker.id) === owner) this.directOwners.delete(worker.id);
        this.emit(input.taskId, team.id);
      };
      await this.enqueue(input.taskId, settleFailure);
      throw error;
    } finally {
      if (owner.settled && this.directOwners.get(worker.id) === owner)
        this.directOwners.delete(worker.id);
    }
  }

  /**
   * Ends the direct messages that failed while their CLI might still have been running, once the
   * runtime reports that its unsettled Turns changed. One still running stays held.
   */
  async settleExitedDirectMessages(taskId: string): Promise<void> {
    if (![...this.directOwners.values()].some((owner) => owner.settleAfterExit !== undefined))
      return;
    await this.enqueue(taskId, async () => {
      for (const owner of [...this.directOwners.values()])
        if (owner.taskId === taskId) await owner.settleAfterExit?.();
    });
  }

  private async runScheduledExecution(input: {
    taskId: string;
    teamId: string;
    leaderId: string;
    workerId: string;
    messageId: string;
    messageSeq: number;
    teamTaskId: string;
    executionId: string;
    doneCriteria: readonly string[];
    resumeAttemptId?: string;
    attemptStartReason?: TeamAttemptStartReason;
  }): Promise<void> {
    // Root/parent-triggered executions already own an inherited immutable seal. Renderer/manual
    // executions have no parent and are sealed here, at the actual dispatch boundary. Retries and
    // resumes hit the same owner id and therefore reuse the existing seal.
    const execution = this.persistence.getTeamExecution(input.executionId);
    const mission = this.persistence.getTeamMissionForExecution(input.executionId);
    const missionStep =
      mission?.steps.find(({ executionId }) => executionId === input.executionId) ?? null;
    const completedMissionContext = (mission?.steps ?? []).flatMap(({ ordinal, checkpoint }) =>
      checkpoint === null ? [] : [`工程${ordinal}チェックポイント: ${checkpoint.summary}`],
    );
    const snapshot = this.persistence.getTeamSnapshot(input.teamId);
    const leader = snapshot.agents.find(({ id }) => id === input.leaderId);
    const storedWorker = snapshot.agents.find(({ id }) => id === input.workerId);
    if (leader === undefined || storedWorker === undefined)
      throw new Error('Execution Agent not found');
    if (execution.accessMode === 'workspace-write' && storedWorker.writeCapable !== true)
      throw new Error('workspace-write execution requires a write-capable Worker');
    const worker = { ...storedWorker, writeCapable: execution.accessMode === 'workspace-write' };
    const startedWithDesktopControl = desktopControlWorker(input.taskId, worker.id) !== undefined;
    let attemptId: string | null = null;
    let budget: TeamExecutionBudgetScope | null = null;
    let missionWorktree: TeamMissionWorktreeRecord | null = null;
    let executionIsolation: TeamExecutionIsolationRecord | null = null;
    try {
      assertNotRetiredManagedLocal(
        worker.modelSelection.connectionId,
        worker.modelSelection.requestedProvider,
      );
      // 作業場所と試行を作る前に確かめる。足りなければ、何も始めていない物として止められる。
      budget = this.reserveExecutionBudget(execution);
      this.persistence.sealTeamExecutionContext({
        taskId: input.taskId,
        executionId: input.executionId,
      });
      await this.verifyWorkspace?.(input.taskId);
      if (this.executionScheduler.isCancellationRequested(input.executionId)) {
        budget.release();
        await this.cleanupCanceledPreflight(
          input,
          worker.id,
          this.persistence.getTeamMissionWorktree(input.executionId),
          this.persistence.getTeamExecutionIsolation(input.executionId),
        );
        return;
      }
      if (execution.accessMode === 'workspace-write') {
        const legacyWorktree = this.persistence.getTeamMissionWorktree(input.executionId);
        const workspace = this.persistence.getEffectiveWorkspaceSet(input.taskId);
        // Preserve an existing legacy worktree on resume.
        if (
          legacyWorktree !== null ||
          (workspace.source === 'task' &&
            missionStep !== null &&
            this.persistence.getTeamExecutionIsolation(input.executionId) === null &&
            (await this.requireWorkspaceWriteEligibility(input.taskId)).every(
              ({ head }) => head !== null,
            ))
        )
          missionWorktree = await this.prepareMissionWorktree(
            input.taskId,
            input.executionId,
            worker.id,
          );
        else
          executionIsolation = await this.prepareExecutionIsolation(
            input.taskId,
            input.executionId,
            worker.id,
          );
      }
      // Claiming dispatch and observing the tombstone are one synchronous Scheduler operation.
      // No cancel can land between this decision and the durable running transition below.
      if (!this.executionScheduler.tryFinishPreflight(input.executionId)) {
        budget.release();
        await this.cleanupCanceledPreflight(input, worker.id, missionWorktree, executionIsolation);
        return;
      }
      this.persistence.transitionTeamExecution({
        executionId: input.executionId,
        to: 'running',
        now: this.isoNow(),
      });
      const dispatchExecution = this.persistence.getTeamExecution(input.executionId);
      const interruptedBefore =
        input.attemptStartReason === 'manual_resume' ||
        (input.attemptStartReason === 'app_restart' &&
          this.persistence.listTeamAttempts(input.executionId).length > 0);
      const contentParts = [
        ...completedMissionContext,
        ...(interruptedBefore ? [RESUME_INSTRUCTION] : []),
        ...(interruptedBefore &&
        this.persistence.listTeamAttempts(input.executionId).at(-1)?.terminalReason ===
          'repeated_operation'
          ? [REPEAT_RESUME_INSTRUCTION]
          : []),
        dispatchExecution.instruction.content,
      ];
      const content = contentParts.join('\n\n');
      let attempt =
        input.resumeAttemptId === undefined
          ? this.persistence.createTeamAttempt(
              input.executionId,
              this.isoNow(),
              input.attemptStartReason ?? 'initial',
            )
          : this.persistence.getTeamAttempt(input.resumeAttemptId);
      if (attempt.executionId !== input.executionId)
        throw new Error('A resumed attempt must belong to the same execution');
      attempt = this.persistence.transitionTeamAttempt({
        attemptId: attempt.id,
        to: 'running',
        now: this.isoNow(),
      });
      attemptId = attempt.id;
      this.persistence.transitionWorkerState(worker.id, 'busy');
      this.persistence.setWorkerCurrentActivity(worker.id, content, this.isoNow());
      this.emit(input.taskId, input.teamId);

      const dispatched = await this.dispatchWithRetry(
        input.teamId,
        leader,
        worker,
        input.messageId,
        input.messageSeq,
        content,
        input.teamTaskId,
        input.doneCriteria,
        input.executionId,
        attempt.id,
        missionWorktree?.path ??
          executionIsolation?.roots.find(({ role }) => role === 'primary')?.isolatedPath,
        execution.accessMode,
        executionIsolation !== null
          ? this.runtimeWorkspaceForIsolation(executionIsolation)
          : missionWorktree !== null
            ? // The one-root set the CLI runtime already derives from the worktree path, so a
              // runtime that reads only the root set works in the same worktree
              // instead of having no Workspace at all (issue #570).
              runtimeWorkspaceSetFromLegacyPath(missionWorktree.path)
            : this.runtimeWorkspaceForTask(input.taskId),
        budget,
        contentParts,
      );
      if (this.executionInterruptions.has(input.executionId)) {
        budget.release();
        budget = null;
        if (
          this.handleRequestedInterruption({
            ...input,
            attemptId: attempt.id,
          })
        ) {
          // The runtime call returned, so a canceled Turn (and its CLI process tree) has ended and
          // an unchanged worktree can go (issue #589). A steered execution is not terminal and keeps
          // its isolation for the re-run.
          if (
            executionIsolation !== null &&
            (await this.reclaimTerminalExecutionIsolation(input.executionId, worker.id, true))
          )
            this.emit(input.taskId, input.teamId);
          return;
        }
      }
      this.persistence.transitionTeamMessageState(input.messageId, 'delivered');
      this.persistence.transitionTeamDelivery({
        messageId: input.messageId,
        to: 'acked',
        now: this.isoNow(),
      });
      budget?.settle(dispatched.usage);
      if (dispatched.resolution !== undefined || dispatched.providerUsage !== undefined)
        this.persistence.recordTeamAttemptProviderResult(
          attempt.id,
          dispatched.resolution,
          dispatched.providerUsage,
        );
      const completion = await this.requireWorkspaceWrite(dispatched, {
        worker,
        accessMode: execution.accessMode,
        executionId: input.executionId,
        worktree: missionWorktree,
        isolation: executionIsolation,
      });
      let changedFiles = [...completion.changedFiles];
      // The status is Main's verdict, so a run that left a criterion unmet is quarantined here
      // rather than integrated.
      const failedWorkspaceWrite =
        (missionWorktree !== null || executionIsolation !== null) &&
        completion.value.status !== 'succeeded';
      // requireWorkspaceWrite is the only step that turns a Worker's own 'succeeded' into 'failed'
      // by checking the workspace itself (issue #584): every other failure — a genuine runtime
      // failure, or judgeWorkerCompletion/confirmWorkerReport relaying what the Worker's own report
      // said (or omitted) — is the Worker's report, not Main's independent check.
      const unverifiedWorkspaceWrite = completion.value.verification.some(
        ({ name, outcome }) => name === WRITE_NOT_ATTEMPTED_VERIFICATION && outcome === 'fail',
      );
      // Legacy single-worktree failures can be rerun in a fresh Attempt. A Project isolation seals
      // every repository as quarantined, so presenting that state as resumable would strand the
      // execution: preparation cannot safely reactivate those worktrees and there is no successful
      // completion to resume integration from.
      const resumableFailedWorkspaceWrite = failedWorkspaceWrite && missionWorktree !== null;
      if (missionWorktree !== null) {
        if (this.worktreeManager === undefined)
          throw new Error('Mission worktree manager is unavailable');
        const finalized = await this.worktreeManager.finalizeChanges({
          agentId: worker.id,
          worktreeId: input.executionId,
          repoPath: missionWorktree.repoPath,
          baseHead: missionWorktree.baseHead,
          commitMessage: this.workerCommitMessage({
            agentId: worker.id,
            teamTaskId: input.teamTaskId,
            missionId: mission?.id ?? null,
            stepOrdinal: missionStep?.ordinal ?? 1,
          }),
        });
        changedFiles = [...finalized.changedFiles];
        missionWorktree = this.persistence.updateTeamMissionWorktree({
          executionId: input.executionId,
          to: 'ready',
          workerHead: finalized.workerHead,
          changedFiles,
          reason: null,
          now: this.isoNow(),
        });
        if (failedWorkspaceWrite)
          missionWorktree = this.persistence.updateTeamMissionWorktree({
            executionId: input.executionId,
            to: 'quarantined',
            reason: `Worker reported failure before integration: ${completion.value.summary}`.slice(
              0,
              2_000,
            ),
            now: this.isoNow(),
          });
        else {
          missionWorktree = await this.queueMissionWorktreeIntegration(missionWorktree);
        }
      }
      const doneEvidence = completion.doneEvidence;
      if (executionIsolation !== null) {
        if (failedWorkspaceWrite)
          this.quarantineExecutionIsolation(
            executionIsolation.executionId,
            `Worker reported failure before integration: ${completion.value.summary}`,
          );
        else {
          this.persistence.saveTeamExecutionIsolationCompletion({
            executionId: input.executionId,
            attemptId: attempt.id,
            teamTaskId: input.teamTaskId,
            agentId: worker.id,
            report: workerReportSchema.parse({
              status: 'completed',
              summary: completion.value.summary,
              findings: [],
              changedFiles,
              artifacts: completion.value.artifacts,
              verification: completion.value.verification,
              risks: completion.value.risks,
              nextActions: [],
              doneEvidence,
            }),
            doneEvidence,
            now: this.isoNow(),
          });
          const finalized = await this.finalizeIsolation({
            isolation: executionIsolation,
            agentId: worker.id,
            teamTaskId: input.teamTaskId,
            missionId: mission?.id ?? null,
            stepOrdinal: missionStep?.ordinal ?? 1,
          });
          executionIsolation = finalized.isolation;
          changedFiles = [...finalized.changedFiles];
        }
      }
      const report = workerReportSchema.parse({
        status: completion.value.status === 'succeeded' ? 'completed' : 'failed',
        summary: completion.value.summary,
        findings: [],
        changedFiles,
        artifacts: completion.value.artifacts,
        verification: completion.value.verification,
        risks: completion.value.risks,
        nextActions: [],
        doneEvidence,
      });
      if (
        executionIsolation !== null &&
        completion.value.status === 'succeeded' &&
        executionIsolation.phase === 'waiting_integration'
      ) {
        this.persistence.saveTeamExecutionIsolationCompletion({
          executionId: input.executionId,
          attemptId: attempt.id,
          teamTaskId: input.teamTaskId,
          agentId: worker.id,
          report,
          doneEvidence,
          now: this.isoNow(),
        });
        executionIsolation = await this.queueIsolationIntegration(executionIsolation);
      }
      let nextMissionExecutionId: string | null = null;
      let completedMission = false;
      // A cleanup it could not record keeps the completion for the startup recovery (issue #569).
      let cleanupRecorded = true;
      if (mission !== null && completion.value.status === 'succeeded') {
        const checkpointResult = this.persistence.completeTeamMissionStep({
          executionId: input.executionId,
          attemptId: attempt.id,
          teamTaskId: input.teamTaskId,
          agentId: worker.id,
          report,
          doneEvidence,
          checkpoint: this.captureMissionCheckpoint(
            input.taskId,
            completion.value.summary,
            changedFiles,
          ),
          now: this.isoNow(),
        });
        nextMissionExecutionId = checkpointResult.nextExecutionId;
        completedMission = checkpointResult.mission.state === 'completed';
        if (completedMission)
          this.diagnostic?.({
            event: 'team.mission.completed',
            taskId: input.taskId,
            teamId: input.teamId,
            missionId: checkpointResult.mission.id,
            workerId: worker.id,
            status: 'completed',
          });
        if (missionWorktree !== null)
          await this.cleanupIntegratedMissionWorktree(missionWorktree, worker.id);
        if (executionIsolation !== null)
          cleanupRecorded = await this.cleanupIntegratedExecutionIsolation(
            executionIsolation,
            worker.id,
          );
      } else {
        this.persistence.completeTeamTaskWithReport({
          teamTaskId: input.teamTaskId,
          agentId: worker.id,
          report,
          doneEvidence,
          now: this.isoNow(),
        });
        this.persistence.transitionTeamAttempt({
          attemptId: attempt.id,
          to: failedWorkspaceWrite ? 'failed' : 'completed',
          now: this.isoNow(),
          terminalReason: failedWorkspaceWrite
            ? unverifiedWorkspaceWrite
              ? 'workspace_write_unverified'
              : 'worker_reported_failure'
            : null,
        });
        this.persistence.transitionTeamExecution({
          executionId: input.executionId,
          to: resumableFailedWorkspaceWrite
            ? 'waiting_resume'
            : completion.value.status === 'succeeded'
              ? 'completed'
              : 'failed',
          now: this.isoNow(),
        });
        if (mission !== null && mission.state === 'running') {
          if (resumableFailedWorkspaceWrite)
            this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
          else this.cancelMissionRemainder(input.executionId, 'failed');
        }
        if (
          mission === null &&
          executionIsolation !== null &&
          completion.value.status === 'succeeded'
        )
          cleanupRecorded = await this.cleanupIntegratedExecutionIsolation(
            executionIsolation,
            worker.id,
          );
      }
      if (executionIsolation?.phase === 'completed' && cleanupRecorded)
        this.persistence.deleteTeamExecutionIsolationCompletion(input.executionId);
      this.persistWorkerResult(
        input.teamId,
        worker,
        leader,
        completion.value,
        input.executionId,
        attempt.id,
      );
      this.persistence.transitionWorkerState(
        worker.id,
        completion.value.status === 'succeeded'
          ? mission !== null && !completedMission
            ? 'waiting'
            : 'done'
          : resumableFailedWorkspaceWrite
            ? 'waiting'
            : 'failed',
      );
      if (completedMission && mission !== null) {
        const missionWorkerIds = new Set(
          mission.steps.map(
            ({ executionId }) => this.persistence.getTeamExecution(executionId).assigneeAgentId,
          ),
        );
        for (const candidate of this.persistence.getTeamSnapshot(input.teamId).agents) {
          if (missionWorkerIds.has(candidate.id) && ['ready', 'waiting'].includes(candidate.state))
            this.persistence.transitionWorkerState(candidate.id, 'done');
        }
      }
      if (nextMissionExecutionId !== null)
        this.schedulePersistedExecution(input.taskId, nextMissionExecutionId, 'initial');
      this.persistence.setWorkerCurrentActivity(worker.id, null, this.isoNow());
      this.diagnostic?.({
        event:
          completion.value.status === 'succeeded'
            ? 'team.execution.completed'
            : 'team.execution.failed',
        taskId: input.taskId,
        teamId: input.teamId,
        workerId: worker.id,
        status: completion.value.status === 'succeeded' ? 'completed' : 'failed',
        result: completion.value.status,
      });
      this.finalizeTeamIfWorkersTerminal(input.teamId);
      this.emit(input.taskId, input.teamId);
      // The runtime call returned, so its turn (and CLI process tree) has already ended.
      if (
        failedWorkspaceWrite &&
        executionIsolation !== null &&
        (await this.reclaimTerminalExecutionIsolation(input.executionId, worker.id, true))
      )
        this.emit(input.taskId, input.teamId);
    } catch (error) {
      budget?.release();
      if (this.executionScheduler.isCancellationRequested(input.executionId)) {
        await this.cleanupCanceledPreflight(
          input,
          worker.id,
          missionWorktree ?? this.persistence.getTeamMissionWorktree(input.executionId),
          executionIsolation ?? this.persistence.getTeamExecutionIsolation(input.executionId),
        );
        return;
      }
      // Team の合計の上限に届いていた。失敗にせず、上げるまで順番待ちに戻す。
      if (attemptId === null && this.isTeamBudgetExceeded(error)) {
        this.scheduleExecution({
          ...input,
          teamLimit: this.persistence.getTeam(input.teamId).policy.maxConcurrentExecutions,
        });
        this.emit(input.taskId, input.teamId);
        return;
      }
      // 担当へ渡す前に止まった。前の担当が進めた作業は、隔離や失敗にせず、続けられる形で残す。
      if (
        attemptId === null &&
        (error instanceof TeamBudgetExceededError ||
          this.persistence.listTeamAttempts(input.executionId).length > 0)
      ) {
        this.stopBeforeStart(input.executionId, RESUME_NOT_STARTED_MESSAGE, error);
        this.emit(input.taskId, input.teamId);
        throw error;
      }
      const integrationResume = error instanceof TeamIntegrationResumeRequiredError;
      if (!integrationResume) this.adoptRequestedStop(input.executionId, attemptId);
      this.recordWorkerEgressDenial(
        {
          taskId: input.taskId,
          teamId: input.teamId,
          ...(mission === null ? {} : { missionId: mission.id }),
        },
        worker.id,
        error,
      );
      const runtimeFailure = workerRuntimeFailureOf(error);
      if (
        attemptId !== null &&
        runtimeFailure !== null &&
        !this.executionInterruptions.has(input.executionId)
      )
        this.recordWorkerRuntimeFailure(
          { taskId: input.taskId, teamId: input.teamId },
          attemptId,
          worker.id,
          runtimeFailure,
        );
      let retryScheduled = false;
      try {
        const interruption = this.executionInterruptions.get(input.executionId)?.kind;
        if (
          attemptId !== null &&
          (interruption === 'steer' || interruption === 'limit') &&
          this.handleRequestedInterruption({ ...input, attemptId })
        ) {
          retryScheduled = true;
          return;
        }
        // A read-only filesystem assignment can still click or type in another app.
        // Replaying the assignment after a failure could repeat that action.
        const mayReplay =
          !startedWithDesktopControl &&
          !integrationResume &&
          !this.executionInterruptions.has(input.executionId) &&
          desktopControlWorker(input.taskId, worker.id) === undefined;
        if (
          mayReplay &&
          attemptId !== null &&
          error instanceof ProviderRateLimitedError &&
          this.requeueRateLimitedExecution(input, attemptId, worker, error)
        ) {
          retryScheduled = true;
          return;
        }
        if (
          mayReplay &&
          attemptId !== null &&
          this.requeueSafeRuntimeFailure(input, attemptId, worker, error)
        ) {
          retryScheduled = true;
          return;
        }
      } finally {
        if (!retryScheduled) {
          if (missionWorktree !== null)
            this.quarantineMissionWorktree(missionWorktree.executionId, error);
          const persistedIsolation =
            executionIsolation ?? this.persistence.getTeamExecutionIsolation(input.executionId);
          if (persistedIsolation !== null && !integrationResume)
            this.quarantineExecutionIsolation(persistedIsolation.executionId, error);
        }
      }
      if (attemptId !== null && this.handleRequestedInterruption({ ...input, attemptId })) {
        if (
          await this.reclaimTerminalExecutionIsolation(
            input.executionId,
            worker.id,
            runtimeStopConfirmed(error),
          )
        )
          this.emit(input.taskId, input.teamId);
        return;
      }
      const failureSummary = (
        error instanceof Error ? error.message : 'Worker runtime failed'
      ).slice(0, 4_000);
      const failureCompletion = workerCompletionSchema.parse({
        status: 'failed',
        summary: failureSummary,
        artifacts: [],
        verification: [
          { name: 'worker-runtime', outcome: 'fail', detail: failureSummary.slice(0, 2_000) },
        ],
        risks: [failureSummary.slice(0, 500)],
      });
      const failureReport = workerReportSchema.parse({
        status: 'failed',
        summary: failureSummary,
        findings: [],
        // What the runtime reported changing before it failed: a committed write stays in the
        // quarantined isolation, so the report lists it as a returned failed completion's does.
        changedFiles:
          error instanceof Error
            ? (this.dispatchFailureChangedFiles.get(error) ?? [])
                .filter((path) => path.length <= 1_024)
                .slice(0, 200)
            : [],
        artifacts: [],
        verification: failureCompletion.verification,
        risks: failureCompletion.risks,
        nextActions: [],
        doneEvidence: [],
      });
      const preflightFailure = attemptId === null;
      const teamTaskStatus = this.persistence.getTeamTask(input.teamTaskId).status;
      if (['assigned', 'running'].includes(teamTaskStatus)) {
        if (preflightFailure || (mission === null && !integrationResume))
          this.persistence.completeTeamTaskWithReport({
            teamTaskId: input.teamTaskId,
            agentId: worker.id,
            report: failureReport,
            doneEvidence: [],
            now: this.isoNow(),
          });
        // 担当へまだ渡っていない依頼は `blocked` にできない。再開は新しい依頼を作る。
        else
          this.persistence.transitionTeamTask(
            input.teamTaskId,
            teamTaskStatus === 'assigned' ? 'canceled' : 'blocked',
            this.isoNow(),
          );
      }
      const terminalReason =
        error instanceof WorkerRuntimeControlError
          ? error.code
          : error instanceof ProviderRateLimitedError
            ? 'rate_limited'
            : error instanceof WorkerEgressDeniedError
              ? 'egress_denied'
              : 'runtime_failure';
      if (attemptId !== null) {
        const attempt = this.persistence.getTeamAttempt(attemptId);
        if (!['completed', 'failed', 'canceled', 'interrupted'].includes(attempt.state))
          this.persistence.transitionTeamAttempt({
            attemptId,
            to: integrationResume ? 'completed' : 'failed',
            now: this.isoNow(),
            terminalReason: integrationResume ? null : terminalReason,
          });
      }
      const execution = this.persistence.getTeamExecution(input.executionId);
      if (
        !preflightFailure &&
        (mission !== null || integrationResume) &&
        !['completed', 'failed', 'canceled'].includes(execution.state)
      ) {
        this.persistence.transitionTeamExecution({
          executionId: execution.id,
          to: 'waiting_resume',
          now: this.isoNow(),
        });
        if (mission?.state === 'running')
          this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
      } else if (!['completed', 'failed', 'canceled'].includes(execution.state))
        this.persistence.transitionTeamExecution({
          executionId: execution.id,
          to: 'failed',
          now: this.isoNow(),
        });
      if (preflightFailure && mission !== null) this.cancelMissionRemainder(execution.id, 'failed');
      // An integration that stopped (a cherry-pick conflict, a changed Workspace) leaves the
      // execution on `waiting_resume` until a person resumes it. The Leader is told so, or its
      // report wait would see nothing and it could report the work as completed (issue #852).
      // A sequential Mission's single-repository worktree conflict also leaves the step on
      // `waiting_resume` (the Mission branch above), so the Leader gets the same blocked report.
      const integrationBlocked =
        integrationResume ||
        (!preflightFailure &&
          mission !== null &&
          error instanceof WorktreeIntegrationConflictError);
      this.persistWorkerResult(
        input.teamId,
        worker,
        leader,
        integrationBlocked ? integrationBlockedCompletion(error) : failureCompletion,
        input.executionId,
        attemptId ?? undefined,
      );
      const current = this.persistence
        .getTeamSnapshot(input.teamId)
        .agents.find(({ id }) => id === worker.id);
      if (
        current?.state === 'busy' ||
        (preflightFailure && current !== undefined && ['ready', 'waiting'].includes(current.state))
      )
        this.persistence.transitionWorkerState(
          worker.id,
          preflightFailure || (mission === null && !integrationResume) ? 'failed' : 'waiting',
        );
      this.persistence.setWorkerCurrentActivity(
        worker.id,
        integrationResume ? INTEGRATION_RESUME_ACTIVITY : null,
        this.isoNow(),
      );
      const delivery = this.persistence.getTeamDelivery(input.messageId);
      if (delivery !== null && !['failed', 'acked'].includes(delivery.state))
        this.persistence.transitionTeamDelivery({
          messageId: input.messageId,
          to: 'failed',
          now: this.isoNow(),
          error: error instanceof Error ? error.message : 'worker failure',
        });
      this.finalizeTeamIfWorkersTerminal(input.teamId);
      this.emit(input.taskId, input.teamId);
      if (
        attemptId !== null &&
        !integrationResume &&
        (await this.reclaimTerminalExecutionIsolation(
          input.executionId,
          worker.id,
          runtimeStopConfirmed(error),
        ))
      )
        this.emit(input.taskId, input.teamId);
      throw error;
    }
  }

  private async cleanupCanceledPreflight(
    input: {
      taskId: string;
      teamId: string;
      executionId: string;
    },
    workerId: string,
    missionWorktree: TeamMissionWorktreeRecord | null,
    executionIsolation: TeamExecutionIsolationRecord | null,
  ): Promise<void> {
    // A steered or resumed execution re-runs in the worktree its earlier attempt used, and that
    // attempt's CLI may still be running in it (issue #548). Only a first dispatch, with no attempt
    // yet, owns a worktree nothing else can be using, so only then is it removed here.
    const reusedWorktree = this.persistence.listTeamAttempts(input.executionId).length > 0;
    const canceled = new Error(
      reusedWorktree
        ? 'Execution canceled before runtime dispatch; an earlier attempt may still use its worktree'
        : 'Execution canceled before runtime dispatch',
    );
    if (missionWorktree !== null && reusedWorktree)
      this.quarantineMissionWorktree(missionWorktree.executionId, canceled);
    else if (missionWorktree !== null) {
      try {
        if (this.worktreeManager !== undefined) {
          const result = await this.worktreeManager.cleanup({
            agentId: workerId,
            worktreeId: missionWorktree.executionId,
            repoPath: missionWorktree.repoPath,
          });
          this.persistence.updateTeamMissionWorktree({
            executionId: missionWorktree.executionId,
            to: result.outcome === 'removed' ? 'cleaned' : 'quarantined',
            reason:
              result.outcome === 'removed'
                ? null
                : 'Canceled preflight worktree remained dirty during cleanup',
            now: this.isoNow(),
          });
        } else this.quarantineMissionWorktree(missionWorktree.executionId, canceled);
      } catch {
        this.quarantineMissionWorktree(missionWorktree.executionId, canceled);
      }
    }
    if (executionIsolation !== null) {
      this.quarantineExecutionIsolation(executionIsolation.executionId, canceled);
      if (!reusedWorktree)
        await this.cleanupIntegratedExecutionIsolation(
          this.persistence.getTeamExecutionIsolation(executionIsolation.executionId) ??
            executionIsolation,
          workerId,
        );
    }
    this.persistence.setWorkerCurrentActivity(workerId, null, this.isoNow());
    this.emit(input.taskId, input.teamId);
  }

  private requeueRateLimitedExecution(
    input: {
      taskId: string;
      teamId: string;
      leaderId: string;
      workerId: string;
      messageId: string;
      messageSeq: number;
      teamTaskId: string;
      executionId: string;
      doneCriteria: readonly string[];
    },
    attemptId: string,
    worker: AgentRecord,
    error: ProviderRateLimitedError,
  ): boolean {
    const attempt = this.persistence.getTeamAttempt(attemptId);
    if (attempt.providerCallOrdinal >= DEFAULT_RATE_LIMIT_RETRY_COUNT) return false;
    const delayMs = rateLimitRetryDelayMs(attempt.providerCallOrdinal, error.retryAfterMs);
    if (delayMs === null) return false;
    const now = this.now();
    const notBeforeMs = now.getTime() + delayMs;
    const waitingAttempt = this.persistence.recordTeamAttemptRateLimited(
      attempt.id,
      now.toISOString(),
      notBeforeMs,
    );
    const waitingExecution = this.persistence.getTeamExecution(input.executionId);
    const requeued = this.executionScheduler.requeueActive(input.executionId, {
      executionId: input.executionId,
      teamId: input.teamId,
      teamLimit: this.persistence.getTeam(input.teamId).policy.maxConcurrentExecutions,
      ...this.connectionSchedulingFields(waitingExecution, input.taskId, input.teamId),
      workerId: waitingExecution.assigneeAgentId,
      onWorkerWaitChanged: () => this.emit(input.taskId, input.teamId),
      notBeforeMs,
      run: () =>
        this.runScheduledExecution({
          ...input,
          resumeAttemptId: waitingAttempt.id,
        }),
    });
    if (!requeued) throw new Error('Rate-limited execution left the Scheduler before retry');
    const currentWorker = this.persistence
      .getTeamSnapshot(input.teamId)
      .agents.find(({ id }) => id === worker.id);
    if (currentWorker?.state === 'busy')
      this.persistence.transitionWorkerState(worker.id, 'waiting');
    this.persistence.setWorkerCurrentActivity(
      worker.id,
      `Provider rate limit retry ${waitingAttempt.providerCallOrdinal}/${DEFAULT_RATE_LIMIT_RETRY_COUNT}`,
      this.isoNow(),
    );
    this.emit(input.taskId, input.teamId);
    return true;
  }

  /**
   * Leaves the egress gate's reason codes in the Team diagnostics (issue #841): the step's own
   * reason says the scan stopped it, and this says which checks did. Codes only, never the bytes.
   */
  private recordWorkerEgressDenial(
    scope: { taskId: string; teamId: string; missionId?: string },
    workerId: string,
    error: unknown,
  ): void {
    if (!(error instanceof WorkerEgressDeniedError)) return;
    this.diagnostic?.({
      event: 'team.attempt.egress_denied',
      ...scope,
      workerId,
      status: 'denied',
      result: error.diagnosticCodes,
    });
  }

  private recordWorkerRuntimeFailure(
    scope: { taskId: string; teamId: string },
    attemptId: string,
    workerId: string,
    error: WorkerRuntimeFailureError,
  ): void {
    const code = error.publicError.code;
    try {
      this.persistence.recordTeamAttemptFailureDiagnostic({
        attemptId,
        runtimeKind: error.runtimeKind,
        runtimeTurnId: error.runtimeTurnId,
        errorCode: code,
        ...(error.failureDiagnostic === undefined ? {} : { diagnostic: error.failureDiagnostic }),
      });
    } catch {
      this.diagnostic?.({
        event: 'team.attempt.failure_diagnostic_unrecorded',
        taskId: scope.taskId,
        teamId: scope.teamId,
        workerId,
        status: 'failed',
        result: code,
      });
    }
    this.diagnostic?.({
      event: 'team.attempt.runtime_failed',
      taskId: scope.taskId,
      teamId: scope.teamId,
      workerId,
      status: 'failed',
      result: code,
    });
  }

  private requeueSafeRuntimeFailure(
    input: {
      taskId: string;
      teamId: string;
      leaderId: string;
      workerId: string;
      messageId: string;
      messageSeq: number;
      teamTaskId: string;
      executionId: string;
      doneCriteria: readonly string[];
    },
    attemptId: string,
    worker: AgentRecord,
    error: unknown,
  ): boolean {
    if (
      worker.writeCapable ||
      // The runtime saw a side effect (a Team operation, a file change) before it failed.
      workerRuntimeFailureOf(error)?.safeToRetry === false ||
      // A Manager that already hired Workers may also have assigned work to them; running it
      // again could hire or assign the same work twice while the first Workers keep running.
      (worker.canDelegate &&
        this.persistence
          .getTeamSnapshot(input.teamId)
          .agents.some(({ parentAgentId }) => parentAgentId === worker.id)) ||
      error instanceof ProviderRateLimitedError ||
      (error instanceof WorkerRuntimeFailureError &&
        error.publicError.code === 'RUNTIME_BILLING_REQUIRED') ||
      (error instanceof WorkerRuntimeControlError && error.code === 'stop_unconfirmed') ||
      // A CLI that may still be running must not get a second one beside it (issue #548); an
      // execution refused for that reason would only be refused again.
      error instanceof WorkerRuntimeExitUnconfirmedError ||
      // The gate judges the same payload the same way, so a retry would only be denied again.
      error instanceof WorkerEgressDeniedError ||
      this.persistence.listTeamAttempts(input.executionId).length >= 2
    )
      return false;
    const reason = error instanceof WorkerRuntimeControlError ? error.code : 'runtime_failure';
    this.persistence.transitionTeamAttempt({
      attemptId,
      to: 'failed',
      now: this.isoNow(),
      terminalReason: reason,
    });
    const queued = this.persistence.transitionTeamExecution({
      executionId: input.executionId,
      to: 'queued',
      now: this.isoNow(),
      queueReason: 'automatic_retry',
    });
    const task = this.persistence.getTeamTask(input.teamTaskId);
    if (task.status === 'running')
      this.persistence.transitionTeamTask(input.teamTaskId, 'waiting', this.isoNow());
    const currentWorker = this.persistence
      .getTeamSnapshot(input.teamId)
      .agents.find(({ id }) => id === worker.id);
    if (currentWorker?.state === 'busy')
      this.persistence.transitionWorkerState(worker.id, 'waiting');
    this.persistence.setWorkerCurrentActivity(
      worker.id,
      '安全な読み取り工程を自動再試行',
      this.isoNow(),
    );
    const requeued = this.executionScheduler.requeueActive(input.executionId, {
      executionId: input.executionId,
      teamId: input.teamId,
      teamLimit: this.persistence.getTeam(input.teamId).policy.maxConcurrentExecutions,
      ...this.connectionSchedulingFields(queued, input.taskId, input.teamId),
      workerId: queued.assigneeAgentId,
      onWorkerWaitChanged: () => this.emit(input.taskId, input.teamId),
      run: () =>
        this.runScheduledExecution({
          ...input,
          attemptStartReason: 'automatic_retry',
        }),
    });
    if (!requeued) throw new Error('Runtime retry left the Scheduler before requeue');
    this.emit(input.taskId, input.teamId);
    return true;
  }

  private handleRequestedInterruption(input: {
    taskId: string;
    teamId: string;
    leaderId: string;
    workerId: string;
    messageId: string;
    messageSeq: number;
    teamTaskId: string;
    executionId: string;
    doneCriteria: readonly string[];
    attemptId: string;
  }): boolean {
    const control = this.executionInterruptions.get(input.executionId);
    if (control === undefined) return false;
    try {
      this.persistence.transitionTeamAttempt({
        attemptId: input.attemptId,
        to: control.kind === 'cancel' ? 'canceled' : 'interrupted',
        now: this.isoNow(),
        terminalReason:
          control.kind === 'cancel'
            ? 'user_canceled'
            : control.kind === 'limit'
              ? (control.limitRun?.stopReason ?? null)
              : 'steered',
      });
      const delivery = this.persistence.getTeamDelivery(input.messageId);
      if (control.kind !== 'cancel' && delivery?.state === 'dispatched')
        // The original instruction reached the Worker and started an attempt. Steering supersedes
        // that attempt; it is not a delivery failure. Marking it failed made the Canvas announce
        // 「配信に失敗しました」 even while the revised attempt was running successfully.
        this.persistence.transitionTeamDelivery({
          messageId: input.messageId,
          to: 'acked',
          now: this.isoNow(),
        });
      else if (
        delivery !== null &&
        ['persisted', 'dispatched', 'timedOut'].includes(delivery.state)
      )
        this.persistence.transitionTeamDelivery({
          messageId: input.messageId,
          to: 'failed',
          now: this.isoNow(),
          error: control.kind === 'cancel' ? 'execution_canceled' : 'execution_steered',
        });
      this.persistence.transitionTeamTask(input.teamTaskId, 'canceled', this.isoNow());
      const worker = this.persistence
        .getTeamSnapshot(input.teamId)
        .agents.find(({ id }) => id === input.workerId);
      if (worker?.state === 'busy') this.persistence.transitionWorkerState(worker.id, 'waiting');
      this.persistence.setWorkerCurrentActivity(input.workerId, null, this.isoNow());

      if (control.kind === 'cancel') {
        const canceled = this.persistence.transitionTeamExecution({
          executionId: input.executionId,
          to: 'canceled',
          now: this.isoNow(),
        });
        // A Turn stopped by an error was quarantined on its way here; one that returned was not.
        this.quarantineCanceledExecutionIsolation(input.executionId);
        this.cancelMissionRemainder(input.executionId);
        this.executionInterruptions.delete(input.executionId);
        control.resolve({ executionId: canceled.id, state: canceled.state });
        this.emit(input.taskId, input.teamId);
        return true;
      }

      if (control.kind === 'limit') {
        const stopped = this.persistence.transitionTeamExecution({
          executionId: input.executionId,
          to: 'waiting_resume',
          now: this.isoNow(),
        });
        const mission = this.persistence.getTeamMissionForExecution(input.executionId);
        if (mission?.state === 'running')
          this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
        this.executionInterruptions.delete(input.executionId);
        control.resolve({ executionId: stopped.id, state: stopped.state });
        this.limitStopSettled(input.taskId, stopped, input.attemptId, control.limitRun);
        this.emit(input.taskId, input.teamId);
        return true;
      }

      const queued = this.persistence.transitionTeamExecution({
        executionId: input.executionId,
        to: 'queued',
        now: this.isoNow(),
        queueReason: 'global_concurrency',
      });
      const revised = this.persistence.reviseQueuedTeamExecution({
        executionId: queued.id,
        createdByAgentId: input.leaderId,
        instruction: control.instruction ?? '',
        now: this.isoNow(),
      });
      const message = this.persistence.createTeamMessage({
        teamId: input.teamId,
        sourceAgentId: input.leaderId,
        targetAgentId: input.workerId,
        content: revised.instruction.content,
        executionId: revised.id,
      });
      const teamTask = this.persistence.createTeamTask({
        teamId: input.teamId,
        messageId: message.id,
        assigneeAgentId: input.workerId,
        createdByAgentId: input.leaderId,
        description: revised.instruction.content,
        doneCriteria: input.doneCriteria,
        now: this.isoNow(),
      });
      this.persistence.createTeamDelivery({ messageId: message.id, now: this.isoNow() });
      const requeued = this.executionScheduler.requeueActive(input.executionId, {
        executionId: input.executionId,
        teamId: input.teamId,
        teamLimit: this.persistence.getTeam(input.teamId).policy.maxConcurrentExecutions,
        ...this.connectionSchedulingFields(revised, input.taskId, input.teamId),
        workerId: revised.assigneeAgentId,
        onWorkerWaitChanged: () => this.emit(input.taskId, input.teamId),
        run: () =>
          this.runScheduledExecution({
            taskId: input.taskId,
            teamId: input.teamId,
            leaderId: input.leaderId,
            workerId: input.workerId,
            messageId: message.id,
            messageSeq: message.seq,
            teamTaskId: teamTask.id,
            executionId: input.executionId,
            doneCriteria: input.doneCriteria,
            attemptStartReason: 'steer',
          }),
      });
      if (!requeued) throw new Error('Running execution left the Scheduler before resume');
      this.executionInterruptions.delete(input.executionId);
      control.resolve({ executionId: revised.id, state: revised.state });
      this.emit(input.taskId, input.teamId);
      return true;
    } catch (error) {
      this.executionInterruptions.delete(input.executionId);
      control.reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  /**
   * 頼んだ Agent への報告と、担当の表示。上限の停止 1 回につき 1 回だけ。作業はもう再開待ちになっていて、
   * 画面にも出るので、残せなくても停止の片付けは続ける（やめると、続けられる変更が隔離される）。
   */
  private reportLimitStop(
    execution: TeamExecutionRecord,
    attemptId: string,
    reason: TeamLimitStopReason | null,
  ): void {
    try {
      this.persistence.setWorkerCurrentActivity(
        execution.assigneeAgentId,
        limitStoppedActivity(reason),
        this.isoNow(),
      );
      const agents = this.persistence.getTeamSnapshot(execution.teamId).agents;
      const worker = agents.find(({ id }) => id === execution.assigneeAgentId);
      const requester = agents.find(({ id }) => id === execution.createdByAgentId);
      if (worker !== undefined && requester !== undefined)
        this.persistWorkerResult(
          execution.teamId,
          worker,
          requester,
          workerCompletionSchema.parse({
            status: 'failed',
            summary:
              reason === 'repeated_operation'
                ? REPEAT_NEEDS_USER_MESSAGE
                : LIMIT_NEEDS_USER_MESSAGE,
            artifacts: [],
            verification: [{ name: 'usage-limit', outcome: 'fail', detail: reason ?? 'limit' }],
            risks: [`人による再開待ち: waiting_resume (${reason ?? 'limit'})`],
          }),
          execution.id,
          attemptId,
        );
    } catch (error) {
      secureLogger.warn('Limit stop was not reported', {
        teamId: execution.teamId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private cancelMissionRemainder(
    currentExecutionId: string,
    terminalState: 'canceled' | 'failed' = 'canceled',
  ): void {
    const mission = this.persistence.getTeamMissionForExecution(currentExecutionId);
    if (
      mission === null ||
      mission.mode === 'graph' ||
      ['completed', 'failed', 'canceled'].includes(mission.state)
    )
      return;
    for (const step of mission.steps) {
      if (step.executionId === currentExecutionId) continue;
      const execution = this.persistence.getTeamExecution(step.executionId);
      if (['completed', 'failed', 'canceled'].includes(execution.state)) continue;
      this.executionScheduler.cancelQueued(execution.id);
      this.persistence.cancelQueuedTeamExecution(execution.id, this.isoNow());
    }
    this.persistence.transitionTeamMission(mission.id, terminalState, this.isoNow());
  }

  /**
   * 「止める」を受けた瞬間に、何も待たずに効かせる。停止の決まりはここだけに書く。
   *
   * - まだ始まっていない作業（計画の残りの工程も）は、予約と DB の両方から取り消す。予約が先なのは、DB に
   *   保存できない時も、使う物を押さえて始める前の確認をしている時も、後から始まらないようにするため。
   * - 動いている作業には、止める印を残す。印のある作業は自動でやり直さず、アプリを開き直しても始まらない。
   * - 担当が終えて取り込み中の物は、最後まで終わらせる。
   *
   * `workerId` が null なら Team の全部。動いている作業を実際に止めて待つのは、この後の
   * `cancelWorkerExecutions`。取り消しは同期に終わり、返す Promise は空の作業場所の片付けだけを待つ。
   */
  private cancelUnstartedWork(teamId: string, workerId: string | null): Promise<unknown> {
    const unschedule = (executionId: string) => {
      this.graphScheduledExecutions.delete(executionId);
      this.executionScheduler.cancelQueued(executionId);
    };
    for (const { id, state, assigneeAgentId } of this.persistence.listTeamExecutions(teamId))
      if (
        (workerId === null || assigneeAgentId === workerId) &&
        !['running', 'completed', 'failed', 'canceled'].includes(state)
      )
        unschedule(id);
    const canceled = this.persistence.requestTeamStop({
      teamId,
      workerId,
      integrating: new Set(this.resumingIntegrations.keys()),
      now: this.isoNow(),
    });
    const reclaims = canceled.map((execution) => {
      unschedule(execution.id);
      return this.retireCanceledIsolation(execution);
    });
    if (canceled.length > 0) this.executionScheduler.notifyReadinessChanged();
    return Promise.all(reclaims);
  }

  /** `cancelUnstartedWork` の失敗だけで、停止を止めない。担当ごとの停止が同じ事をやり直し、知らせる。 */
  private async cancelUnstartedWorkIfPossible(teamId: string, workerId: string | null) {
    try {
      await this.cancelUnstartedWork(teamId, workerId);
    } catch {
      // 上のとおり。
    }
  }

  /** 利用者の停止の前に呼ぶ。知らせの印を残せなくても、停止は止めない。 */
  private silenceDependencyWaiters(teamId: string, executionIds: readonly string[]): void {
    try {
      this.persistence.silenceTeamDependencyWaiters(teamId, executionIds, this.isoNow());
    } catch {
      secureLogger.error('Stopped dependencies could not be recorded', undefined, {
        category: 'team',
        event: 'team_dependency_silence_failed',
      });
    }
  }

  private isEnded(executionId: string): boolean {
    return ['completed', 'failed', 'canceled'].includes(
      this.persistence.getTeamExecution(executionId).state,
    );
  }

  private isStopping(teamId: string, workerId: string): boolean {
    return this.stopping.has(teamId) || this.stopping.has(workerId);
  }

  /** この Team か担当の作業を、返す関数を呼ぶまで始めない。 */
  private holdWork(id: string): () => void {
    const release = countUp(this.stopping, id);
    return () => {
      release();
      this.executionScheduler.notifyReadinessChanged();
    };
  }

  /**
   * 1 人を止める。停止の形は `stopAll` と同じで、担当を止めるのも待つのも順番待ちの外で行う。ほかの操作や
   * ほかの停止を待たず、待たせもしない。
   */
  async stopWorker(
    taskId: string,
    agentId: string,
    /** 画面からの停止だけ true。待つ仕事があっても Leader を起こさない。 */
    options: Readonly<{ byUser?: boolean }> = {},
  ): Promise<WorkerSummary> {
    const deadline = Date.now() + STOP_WAIT_LIMIT_MS;
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) throw new Error('Team not found');
    const worker = this.persistence
      .getTeamSnapshot(team.id)
      .agents.find(({ id, kind }) => id === agentId && kind === 'worker');
    if (worker === undefined) throw new Error('Worker not found');
    const silence = () => {
      if (options.byUser === true)
        this.silenceDependencyWaiters(
          team.id,
          this.persistence
            .listTeamExecutions(team.id)
            .filter(({ id, assigneeAgentId }) => assigneeAgentId === worker.id && !this.isEnded(id))
            .map(({ id }) => id),
        );
    };
    silence();
    const release = this.holdWork(worker.id);
    try {
      await this.haltWorker(team.id, worker.id, deadline);
      // 止める間に始めたグラフの、まだ始まっていない工程は、確かめる物が無い。先に取り消す。
      void this.cancelUnstartedWorkIfPossible(team.id, worker.id);
      // グラフの担当は、終わりを確かめられなくても失敗にならず、再開待ちで残る（`recordStopAll` と同じ）。
      if (this.hasUnfinishedGraphExecution(team.id, worker.id)) {
        this.emit(taskId, team.id);
        throw new TeamStopWaitingError('unconfirmed');
      }
      const stopped = this.markWorkerStopped(team.id, worker.id);
      this.closeEndedGraphMissions(team.id);
      this.emit(taskId, team.id);
      return this.workerSummary(stopped);
    } finally {
      // 先に並んでいた操作がこの担当に渡した作業も、始めさせずに取り消す。
      const swept = this.enqueue(taskId, () => {
        silence();
        return this.cancelUnstartedWorkIfPossible(team.id, worker.id);
      });
      void swept.then(release, release);
    }
  }

  /** 止め終わるのを待つ間に、担当が自分で終わっていることがある。その時の状態は変えない。 */
  private markWorkerStopped(teamId: string, workerId: string): AgentRecord {
    const worker = this.persistence
      .getTeamSnapshot(teamId)
      .agents.find(({ id }) => id === workerId);
    if (worker === undefined) throw new Error('Worker not found');
    if (!['done', 'failed', 'stopped'].includes(worker.state))
      this.persistence.transitionWorkerState(workerId, 'stopped');
    return this.persistence.setWorkerCurrentActivity(workerId, null, this.isoNow());
  }

  /**
   * 全部を止める。押した瞬間に、順番待ちの外で全員を同時に止め始める。順番を待つのは、止めた後の記録と、
   * 先に並んでいた操作が作った物の片付けだけ。待つ時間の上限は、押した時から数える。
   */
  async stopAll(taskId: string): Promise<TeamDetail> {
    const deadline = Date.now() + STOP_WAIT_LIMIT_MS;
    const turnId = this.persistence.getActiveTurnId(taskId);
    // Before queueing: a hire still checking the Workspace outside the queue must not run after it.
    this.revokePendingHires(taskId, turnId);
    // 最初の担当を雇っている途中なら、Team はまだ無い。その時は、記録の順番が来た時に止める。
    const team = this.persistence.getTeamByTask(taskId);
    if (team !== null && turnId !== null) this.stoppedTurns.set(team.id, turnId);
    const release = team === null ? () => undefined : this.holdWork(team.id);
    const halted =
      team === null
        ? Promise.resolve(new Map<string, unknown>())
        : this.haltWorkers(team.id, deadline, () => true);
    const recorded = halted.then((halts) =>
      this.enqueue(taskId, () => this.recordStopAll(taskId, halts, deadline)),
    );
    const settled = Promise.allSettled([this.teamStops.get(taskId), recorded]);
    this.teamStops.set(taskId, settled);
    void settled.then(() => {
      release();
      if (this.teamStops.get(taskId) === settled) this.teamStops.delete(taskId);
    });
    const halts = await halted;
    // 順番がまだ来なくても、担当を止めるのは済んでいる。記録は、順番が来た時に必ず行う。
    return withinStopLimit(
      recorded,
      deadline,
      () =>
        [...halts.values()].find((failure) => failure !== null) ??
        new TeamStopWaitingError('record'),
    );
  }

  /**
   * 1 人を止め、上限まで待つ。過ぎたら知らせるが、止まったと分かるまでは、この担当の作業を始めない。
   */
  private haltWorker(teamId: string, workerId: string, deadline: number): Promise<void> {
    const release = this.holdWork(workerId);
    const halted = this.cancelWorkerExecutions(teamId, workerId, deadline);
    void halted.then(release, release);
    return withinStopLimit(halted, deadline, () => {
      const integrating = this.persistence
        .listTeamExecutions(teamId)
        .some(({ id, assigneeAgentId }) => assigneeAgentId === workerId && this.isFinalizing(id));
      return new TeamStopWaitingError(integrating ? 'integration' : 'unconfirmed');
    });
  }

  /**
   * `include` に当たる担当を同時に止め、担当ごとの失敗（無ければ `null`）を返す。1 人の停止を確かめられ
   * なくても、ほかの担当は止める。1 人ずつだと、取り込み中や止まるのが遅い担当を待つ間、ほかが動き続ける。
   */
  private async haltWorkers(
    teamId: string,
    deadline: number,
    include: (workerId: string) => boolean,
  ): Promise<Map<string, unknown>> {
    const workerIds = this.persistence
      .getTeamSnapshot(teamId)
      .agents.filter(({ id, kind }) => kind === 'worker' && include(id))
      .map(({ id }) => id);
    void this.cancelUnstartedWorkIfPossible(teamId, null);
    const stops = await Promise.allSettled(
      workerIds.map((id) => this.haltWorker(teamId, id, deadline)),
    );
    return new Map(
      stops.map((stop, index) => [
        workerIds[index]!,
        stop.status === 'fulfilled' ? null : stop.reason,
      ]),
    );
  }

  /** 全員を止めた後の記録。順番待ちの中で行う。 */
  private async recordStopAll(
    taskId: string,
    halts: Map<string, unknown>,
    deadline: number,
  ): Promise<TeamDetail> {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) throw new Error('Team not found');
    // 先に並んでいた操作が作った担当・作業と、取り込みを待ち切れなかった担当を、もう一度止める。
    const again = await this.haltWorkers(team.id, deadline, (id) => {
      const failure = halts.get(id);
      return (
        failure === undefined ||
        (failure instanceof TeamStopWaitingError && failure.reason === 'integration') ||
        (failure === null && this.hasUnfinishedWork(team.id, id))
      );
    });
    for (const [id, failure] of again) halts.set(id, failure);
    const workers = this.persistence
      .getTeamSnapshot(team.id)
      .agents.filter(({ kind }) => kind === 'worker');
    const stopFailures: unknown[] = [];
    const unconfirmedWorkerIds = new Set<string>();
    for (const [id, failure] of halts) {
      if (failure === null) continue;
      stopFailures.push(failure);
      unconfirmedWorkerIds.add(id);
    }
    if (stopFailures.length > 0) {
      for (const worker of workers) {
        if (unconfirmedWorkerIds.has(worker.id)) continue;
        // An unconfirmed Graph stop does not throw: its execution is left waiting to resume.
        if (this.hasUnfinishedGraphExecution(team.id, worker.id)) {
          stopFailures.push(new Error('Graph Worker stop is unconfirmed'));
          continue;
        }
        this.markWorkerStopped(team.id, worker.id);
      }
      this.emit(taskId, team.id);
      if (
        stopFailures.length === 1 ||
        stopFailures.every((error) => error instanceof TeamStopWaitingError)
      )
        throw stopFailures[0];
      throw new AggregateError(
        stopFailures,
        stopFailures
          .map((error) => (error instanceof Error ? error.message : String(error)))
          .join(' / '),
      );
    }
    const graphMissions = this.persistence
      .listTeamMissions(team.id)
      .filter(
        (mission) =>
          mission.mode === 'graph' && !['completed', 'failed', 'canceled'].includes(mission.state),
      );
    for (const mission of graphMissions) {
      if (
        mission.steps.some(
          (step) =>
            !['completed', 'failed', 'canceled'].includes(
              this.persistence.getTeamExecution(step.executionId).state,
            ),
        )
      )
        throw new Error('Graph Worker stop is unconfirmed');
      const reservations = this.persistence.listGraphResourceReservations(mission.id);
      if (
        reservations.some(
          (owner) =>
            owner.state !== 'released' ||
            this.persistence.getGraphIntegrationHold(owner.id)?.integrationActive,
        )
      )
        throw new Error('Graph resources remain active');
      // A single step's cancel must leave independent branches runnable; only Team stop owns this state.
      this.persistence.transitionTeamMission(mission.id, 'canceled', this.isoNow());
    }
    for (const worker of workers) this.markWorkerStopped(team.id, worker.id);
    const current = this.persistence.getTeam(team.id);
    if (current.state === 'active' || current.state === 'paused') {
      this.persistence.transitionTeamState(team.id, 'winding_down');
      this.persistence.transitionTeamState(team.id, 'completed');
    } else if (current.state === 'forming') {
      this.persistence.transitionTeamState(team.id, 'failed');
    }
    this.emit(taskId, team.id);
    return this.detail(team.id);
  }

  private hasUnfinishedWork(teamId: string, workerId: string): boolean {
    return (
      this.directOwners.has(workerId) ||
      this.persistence
        .listTeamExecutions(teamId)
        .some(({ id, assigneeAgentId }) => assigneeAgentId === workerId && !this.isEnded(id))
    );
  }

  private hasUnfinishedGraphExecution(teamId: string, workerId: string): boolean {
    return this.persistence
      .listTeamExecutions(teamId)
      .some(
        (execution) =>
          execution.assigneeAgentId === workerId &&
          !['completed', 'failed', 'canceled'].includes(execution.state) &&
          this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph',
      );
  }

  private async cancelWorkerExecutions(
    teamId: string,
    workerId: string,
    deadline: number,
  ): Promise<void> {
    const direct = this.directOwners.get(workerId);
    if (direct) {
      direct.cancelled = true;
      direct.cancel();
    }
    let requestFailure: unknown;
    try {
      await this.cancelUnstartedWork(teamId, workerId);
    } catch (error) {
      // 取り消しを残せなくても、動いている担当は止める。
      requestFailure = error;
    }
    const assigned = this.persistence
      .listTeamExecutions(teamId)
      .filter(({ assigneeAgentId }) => assigneeAgentId === workerId);
    let stoppedRunningRuntime = false;
    for (const { id } of assigned) {
      await this.waitForFinalizing(id, deadline);
      const execution = this.persistence.getTeamExecution(id);
      if (['completed', 'failed', 'canceled'].includes(execution.state)) continue;
      if (this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph') {
        await this.cancelGraphExecution(execution);
        continue;
      }
      if (execution.state === 'running') {
        await this.interruptRunningExecution(execution, 'cancel', null);
        stoppedRunningRuntime = true;
        continue;
      }
      // 取り込みが止まって再開待ちになった物など、上の取り消しの後で待ちに戻った作業。
      await this.cancelUnstartedWork(teamId, workerId);
    }
    if (!stoppedRunningRuntime) await this.runtime.stop(workerId);
    if (direct) {
      if (this.runtime.hasUnsettledTurn?.(workerId, direct.messageId) === true)
        throw new WorkerRuntimeExitUnconfirmedError('Worker direct dispatch stop is unconfirmed');
      // A rejected stop retains ownership and budget so a later confirmed stop can settle them.
      direct.finishCancelled();
      if (this.directOwners.get(workerId) === direct) this.directOwners.delete(workerId);
    }
    if (requestFailure !== undefined) throw requestFailure;
  }

  /**
   * 終わった担当の変更を取り込んでいる間は、途中で止めずに終わりを待つ。結果を失わず、「止めた」と返した
   * 後に変更が入ることも無い。ほかの操作を長く止めないよう、待つ時間には上限がある。
   */
  private async waitForFinalizing(executionId: string, deadline: number): Promise<void> {
    while (this.isFinalizing(executionId)) {
      if (Date.now() >= deadline) throw new TeamStopWaitingError('integration');
      await wait(ORPHANED_RUN_CHECK_MS, undefined, { ref: false });
    }
  }

  /** 止めている途中でアプリが閉じた作業を、続けられる「中断」にせず、止めた物として終わらせる。 */
  private cancelStopRequestedExecutions(): void {
    for (const execution of this.persistence.listStopRequestedTeamExecutions()) {
      const { taskId } = this.persistence.getTeam(execution.teamId);
      if (this.persistence.getTeamMissionForExecution(execution.id)?.mode === 'graph') {
        // グラフの工程は、使っていた物の片付けまで確かめて取り消す。自動では始まらない。
        void this.cancelExecution(taskId, execution.id)
          .then(() => this.closeEndedGraphMissions(execution.teamId))
          .catch(() => undefined);
        continue;
      }
      this.persistence.cancelQueuedTeamExecution(execution.id, this.isoNow());
      this.quarantineCanceledExecutionIsolation(execution.id);
      this.cancelMissionRemainder(execution.id);
      this.persistence.setWorkerCurrentActivity(execution.assigneeAgentId, null, this.isoNow());
    }
  }

  /**
   * 工程は全部終わったのに、「全部止める」の記録の前にアプリが閉じて、開いたまま残ったグラフの計画を閉じる。
   * 再開できる工程が無いので、残すと誰も進められない「再開待ち」に見え続ける。
   */
  private closeEndedGraphMissions(teamId: string): void {
    for (const mission of this.persistence.listTeamMissions(teamId))
      if (
        mission.mode === 'graph' &&
        !['completed', 'failed', 'canceled'].includes(mission.state) &&
        mission.steps.every(({ executionId }) => this.isEnded(executionId))
      )
        this.persistence.transitionTeamMission(mission.id, 'canceled', this.isoNow());
  }

  /**
   * グラフの「統合を再開」の途中でアプリが閉じた物を、また止めたり再開したりできる状態に戻す。取り込みは
   * このアプリの中で動くので、もう続いていない。どこまで進んだかは、再開する時に Git の状態から確かめ直す。
   */
  private settleInterruptedGraphIntegrations(): void {
    for (const task of this.persistence.listTasks()) {
      const team = this.persistence.getTeamByTask(task.id);
      if (team === null) continue;
      for (const { id, mode } of this.persistence.listTeamMissions(team.id)) {
        if (mode !== 'graph') continue;
        for (const owner of this.persistence.listGraphResourceReservations(id)) {
          const hold = this.persistence.getGraphIntegrationHold(owner.id);
          if (hold?.integrationActive)
            this.persistence.pauseGraphIntegrationResume(
              owner.id,
              hold.resumeOrdinal,
              '変更の取り込みの途中でアプリが閉じました。もう一度、統合を再開してください。',
              this.isoNow(),
            );
        }
      }
    }
  }

  recoverOnStartup(): ReturnType<PersistenceClient['recoverTeamsOnStartup']> {
    this.settleInterruptedGraphIntegrations();
    this.cancelStopRequestedExecutions();
    const recovered = this.persistence.recoverTeamsOnStartup(this.isoNow());
    for (const task of this.persistence.listTasks()) {
      const team = this.persistence.getTeamByTask(task.id);
      if (team === null) continue;
      this.closeEndedGraphMissions(team.id);
      for (const queued of this.persistence.listQueuedTeamExecutions(team.id)) {
        const mission = this.persistence.getTeamMissionForExecution(queued.id);
        if (mission?.mode === 'graph') continue;
        // 接続の空き待ちも waiting_rate_limit になる。429 で試行を残した時だけ同じ配信を続ける。
        const retry =
          queued.startedAt === null ? null : this.persistence.getTeamRateLimitRetry(queued.id);
        const pausedWrite = retry !== null && queued.accessMode === 'workspace-write';
        const missionStep = mission?.steps.find(({ executionId }) => executionId === queued.id);
        const previousCheckpoint =
          missionStep === undefined
            ? null
            : (mission?.steps.find(({ ordinal }) => ordinal === missionStep.ordinal - 1)
                ?.checkpoint ?? null);
        if (
          pausedWrite ||
          (mission !== null &&
            previousCheckpoint !== null &&
            previousCheckpoint.gitHead !== null &&
            !this.workspaceFingerprintMatches(task.id, previousCheckpoint))
        ) {
          this.persistence.transitionTeamExecution({
            executionId: queued.id,
            to: 'waiting_resume',
            now: this.isoNow(),
          });
          if (mission?.state === 'running')
            this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
          this.persistence.setWorkerCurrentActivity(
            queued.assigneeAgentId,
            pausedWrite
              ? '書き込み作業の再試行前にアプリが閉じたため再開待ち'
              : 'チェックポイント後にWorkspaceが変更されたため再開待ち',
            this.isoNow(),
          );
          this.emit(task.id, team.id);
          continue;
        }
        // A Mission hard-timeout is a deliberate human/manual-resume boundary. Re-queuing it on
        // startup bypasses that gate and can fail/cancel the remaining steps before the UI can
        // present the resume decision. Integration-specific waiting states are handled below.
        if (queued.state === 'waiting_resume') continue;
        const execution =
          queued.state === 'queued' || retry !== null
            ? queued
            : this.persistence.transitionTeamExecution({
                executionId: queued.id,
                to: 'queued',
                now: this.isoNow(),
                queueReason: 'recovery',
              });
        const dispatch = this.persistence.getTeamExecutionDispatch(execution.id);
        this.scheduleExecution({
          taskId: task.id,
          teamId: team.id,
          teamLimit: team.policy.maxConcurrentExecutions,
          leaderId: execution.createdByAgentId,
          workerId: execution.assigneeAgentId,
          messageId: dispatch.messageId,
          messageSeq: dispatch.messageSeq,
          teamTaskId: dispatch.teamTaskId,
          executionId: execution.id,
          doneCriteria: dispatch.doneCriteria,
          attemptStartReason: 'app_restart',
          ...retry,
          // A recovered assignment is paced as a fresh one is (Issue #854): the pace window lives
          // in memory, so without this a backlog left at restart would all start at once.
          // Mission steps are not paced on either path.
          ...(mission === null ? { paceKey: team.id } : {}),
        });
      }
      for (const execution of this.persistence
        .listTeamExecutions(team.id)
        .filter(({ state }) => state === 'waiting_resume')) {
        const isolation = this.persistence.getTeamExecutionIsolation(execution.id);
        const completion = this.persistence.getTeamExecutionIsolationCompletion(execution.id);
        if (
          isolation === null ||
          completion === null ||
          (isolation.phase !== 'waiting_integration' &&
            (isolation.phase !== 'waiting_resume' || isolation.resumeKind !== 'integration'))
        )
          continue;
        const mission = this.persistence.getTeamMissionForExecution(execution.id);
        const resume =
          mission === null
            ? this.resumeExecutionIntegration(task.id, execution.id)
            : this.resumeMission(task.id, mission.id);
        void resume.catch(() => undefined);
      }
    }
    void this.recoverIntegratedWorktreeCleanup();
    void this.recoverTerminalWorktreeReclaim();
    return recovered;
  }

  private scheduleExecution(input: {
    taskId: string;
    teamId: string;
    teamLimit: number;
    leaderId: string;
    workerId: string;
    messageId: string;
    messageSeq: number;
    teamTaskId: string;
    executionId: string;
    doneCriteria: readonly string[];
    resumeAttemptId?: string;
    notBeforeMs?: number;
    attemptStartReason?: TeamAttemptStartReason;
    paceKey?: string;
  }): void {
    const execution = this.persistence.getTeamExecution(input.executionId);
    if (execution.assigneeAgentId !== input.workerId || execution.teamId !== input.teamId)
      throw new Error('Scheduled execution Worker/Team mismatch');
    // 前の工程の後片付けなどを待つ間に、止められていることがある。
    if (this.isEnded(execution.id)) return;
    const job: TeamExecutionJob = {
      executionId: input.executionId,
      workerId: execution.assigneeAgentId,
      teamId: input.teamId,
      teamLimit: input.teamLimit,
      ...(input.notBeforeMs === undefined ? {} : { notBeforeMs: input.notBeforeMs }),
      ...(input.paceKey === undefined ? {} : { paceKey: input.paceKey }),
      ...this.connectionSchedulingFields(execution, input.taskId, input.teamId),
      ...(execution.exclusive === null
        ? {}
        : {
            exclusive: execution.exclusive,
            onResourceWaitChanged: () => this.emit(input.taskId, input.teamId),
          }),
      isReady: () =>
        teamDependenciesMet(
          this.persistence.getTeamDependencyViews(input.teamId).get(input.executionId),
        ) &&
        !this.graphIntegrationWorkers.has(execution.assigneeAgentId) &&
        !this.persistence.hasGraphResourceOwnerForWorker(execution.assigneeAgentId),
      onWorkerWaitChanged: () => this.emit(input.taskId, input.teamId),
      run: () =>
        this.runScheduledExecution({
          taskId: input.taskId,
          teamId: input.teamId,
          leaderId: input.leaderId,
          workerId: input.workerId,
          messageId: input.messageId,
          messageSeq: input.messageSeq,
          teamTaskId: input.teamTaskId,
          executionId: input.executionId,
          doneCriteria: input.doneCriteria,
          ...(input.resumeAttemptId === undefined
            ? {}
            : { resumeAttemptId: input.resumeAttemptId }),
          ...(input.attemptStartReason === undefined
            ? {}
            : { attemptStartReason: input.attemptStartReason }),
        }),
    };
    // 再開待ちになった直後は、前の処理の片付けがまだ続いている。終わってから始める。
    if (!this.executionScheduler.requeueActive(input.executionId, job))
      this.executionScheduler.submit(job);
  }

  private schedulePersistedExecution(
    taskId: string,
    executionId: string,
    attemptStartReason: TeamAttemptStartReason,
  ): void {
    const execution = this.persistence.getTeamExecution(executionId);
    const team = this.persistence.getTeam(execution.teamId);
    const dispatch = this.persistence.getTeamExecutionDispatch(execution.id);
    this.scheduleExecution({
      taskId,
      teamId: team.id,
      teamLimit: team.policy.maxConcurrentExecutions,
      leaderId: execution.createdByAgentId,
      workerId: execution.assigneeAgentId,
      messageId: dispatch.messageId,
      messageSeq: dispatch.messageSeq,
      teamTaskId: dispatch.teamTaskId,
      executionId: execution.id,
      doneCriteria: dispatch.doneCriteria,
      attemptStartReason,
    });
  }

  private connectionSchedulingFields(
    execution: TeamExecutionRecord,
    taskId: string,
    teamId: string,
  ):
    | Pick<TeamExecutionJob, 'connection' | 'onConnectionWait' | 'onConnectionRejected'>
    | Record<never, never> {
    if (execution.modelSelection.connectionId === null) return {};
    const connection = this.persistence.getProviderConnection(
      execution.modelSelection.connectionId,
    );
    this.executionScheduler.configureConnection(connection);
    return {
      connection: {
        connectionId: connection.id,
        queueOrdinal: execution.queueOrdinal ?? 0,
        queuedAt: execution.queuedAt ?? this.isoNow(),
        estimatedTokens: TEAM_EXECUTION_ESTIMATE.tokens,
      },
      onConnectionWait: (reason: ConnectionWaitReason) =>
        this.markExecutionWaitingForConnection(taskId, teamId, execution.id, reason),
      onConnectionRejected: () => {
        this.stopBeforeStart(execution.id, CONNECTION_CAPACITY_MESSAGE);
        this.emit(taskId, teamId);
      },
    };
  }

  /**
   * 接続や使う量の上限などで、担当を始められない。前の担当が途中まで進めた作業と Mission の工程は、直した
   * 後に続けられるよう再開待ちにする。まだ何もしていない作業は、始める前の失敗と同じに片付ける。
   */
  private stopBeforeStart(executionId: string, fallback: string, cause?: unknown): void {
    const execution = this.persistence.getTeamExecution(executionId);
    if (
      !['queued', 'waiting_rate_limit', 'waiting_verification', 'running'].includes(execution.state)
    )
      return;
    const mission = this.persistence.getTeamMissionForExecution(execution.id);
    const parked = mission !== null || this.persistence.listTeamAttempts(execution.id).length > 0;
    this.persistence.transitionTeamExecution({
      executionId: execution.id,
      to: parked ? 'waiting_resume' : 'failed',
      now: this.isoNow(),
    });
    if (mission?.state === 'running')
      this.persistence.transitionTeamMission(mission.id, 'waiting_resume', this.isoNow());
    const message = this.reportExecutionNotStarted(execution.id, fallback, cause);
    if (parked) return;
    const dispatch = this.persistence.getTeamExecutionDispatch(execution.id);
    if (['assigned', 'running'].includes(this.persistence.getTeamTask(dispatch.teamTaskId).status))
      this.persistence.completeTeamTaskWithReport({
        teamTaskId: dispatch.teamTaskId,
        agentId: execution.assigneeAgentId,
        report: workerReportSchema.parse({
          ...notStartedCompletion(message, ''),
          findings: [],
          changedFiles: [],
          nextActions: [],
          doneEvidence: [],
        }),
        doneEvidence: [],
        now: this.isoNow(),
      });
    const worker = this.persistence
      .getTeamSnapshot(execution.teamId)
      .agents.find(({ id }) => id === execution.assigneeAgentId);
    if (worker !== undefined && ['ready', 'waiting'].includes(worker.state))
      this.persistence.transitionWorkerState(worker.id, 'failed');
    const delivery = this.persistence.getTeamDelivery(dispatch.messageId);
    if (delivery !== null && !['failed', 'acked'].includes(delivery.state))
      this.persistence.transitionTeamDelivery({
        messageId: dispatch.messageId,
        to: 'failed',
        now: this.isoNow(),
        error: message,
      });
    this.finalizeTeamIfWorkersTerminal(execution.teamId);
  }

  refreshConnectionAdmission(connection: ProviderConnection): void {
    this.executionScheduler.configureConnection(connection);
  }

  private markExecutionWaitingForConnection(
    taskId: string,
    teamId: string,
    executionId: string,
    reason: ConnectionWaitReason,
  ): void {
    const execution = this.persistence.getTeamExecution(executionId);
    if (execution.state !== 'queued') return;
    this.persistence.transitionTeamExecution({
      executionId,
      to: 'waiting_rate_limit',
      now: this.isoNow(),
      queueReason: reason === 'connection_concurrency' ? 'connection_concurrency' : 'rate_limit',
    });
    this.emit(taskId, teamId);
  }

  /**
   * True while a durable execution is queued/running or a legacy dispatch is busy. With
   * `progressingOnly`, an execution parked on `waiting_resume` for a person (an integration that
   * stopped, a failed Mission step) is not counted: nothing reports until it is resumed, so a
   * report wait must not keep polling for it (issue #852). A Graph step already resumed and only
   * waiting for admission is still counted. The later steps held up behind such a step are not
   * counted either: they cannot start until it is resumed.
   */
  hasBusyWorkers(
    taskId: string,
    options: { progressingOnly?: boolean; requesterAgentId?: string } = {},
  ): boolean {
    return (
      this.workersAtWork(taskId, options.progressingOnly === true, options.requesterAgentId).size >
      0
    );
  }

  /**
   * 終わっていない作業を持つ担当と、直接の会話で busy の担当。`progressingOnly` では、終わっていない
   * 実行がすべて再開待ちの担当を、busy でも数えない。`requesterAgentId` があれば、その Agent が頼んだ
   * 作業だけを見る。報告が届くのはその作業だけで、待っている Manager 自身も数えない。
   */
  private workersAtWork(
    taskId: string,
    progressingOnly: boolean,
    requesterAgentId?: string,
  ): ReadonlySet<string> {
    const atWork = new Set<string>();
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return atWork;
    const parked = new Set<string>();
    for (const execution of this.persistence.listTeamExecutions(team.id)) {
      if (['completed', 'failed', 'canceled'].includes(execution.state)) continue;
      if (requesterAgentId !== undefined && execution.createdByAgentId !== requesterAgentId)
        continue;
      const waits = progressingOnly && this.isParkedForResume(execution);
      (waits ? parked : atWork).add(execution.assigneeAgentId);
    }
    if (requesterAgentId !== undefined) return atWork;
    for (const { id, kind, state } of this.persistence.getTeamSnapshot(team.id).agents)
      if (kind === 'worker' && state === 'busy' && !parked.has(id)) atWork.add(id);
    return atWork;
  }

  /** 始められる順番なのに、Team の合計の上限が上がるのを待っているか。 */
  private waitsForTeamLimit({ id, teamId }: Pick<TeamExecutionRecord, 'id' | 'teamId'>): boolean {
    return (
      this.isTeamLimitReached(teamId) &&
      this.executionScheduler.snapshot().queuedExecutionIds.includes(id)
    );
  }

  /** 人が再開するまで動かない実行か。Mission では、再開待ちの工程の後ろで待つ工程も含む。 */
  private isParkedForResume(
    execution: Pick<TeamExecutionRecord, 'id' | 'state' | 'teamId'>,
    parkedSeen: Set<string> = new Set(),
  ): boolean {
    const { id, state } = execution;
    if (this.waitsForTeamLimit(execution)) return true;
    if (state === 'waiting_resume') return !this.graphScheduledExecutions.has(id);
    if (state !== 'assigned' && state !== 'queued') return false;
    // 前の仕事が行き止まりか、人が再開するまで動かないなら、待つ側も自分では進まない。
    const waits = this.persistence.getTeamDependencyViews(execution.teamId).get(id);
    if (
      waits !== undefined &&
      waits.some(
        (wait) =>
          wait.kind !== 'order' &&
          (wait.state === 'blocked' ||
            (wait.state === 'waiting' &&
              !parkedSeen.has(wait.executionId) &&
              this.isParkedForResume(
                this.persistence.getTeamExecution(wait.executionId),
                parkedSeen.add(id),
              ))),
      )
    )
      return true;
    const mission = this.persistence.getTeamMissionForExecution(id);
    if (mission === null) return false;
    if (mission.mode !== 'graph') return state === 'assigned' && mission.state === 'waiting_resume';
    const graph = this.persistence.getGraphTeamMission(mission.id);
    const own = graph?.steps.find(({ executionId }) => executionId === id);
    if (graph === null || own === undefined) return false;
    const seen = new Set<string>();
    const pending = [own.key];
    for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
      for (const dependency of graph.plan.steps.find((step) => step.key === key)?.dependsOn ?? []) {
        if (seen.has(dependency)) continue;
        seen.add(dependency);
        const step = graph.steps.find((candidate) => candidate.key === dependency);
        if (step === undefined) continue;
        const upstream = this.persistence.getTeamExecution(step.executionId).state;
        if (
          upstream === 'failed' ||
          upstream === 'canceled' ||
          (upstream === 'waiting_resume' && !this.graphScheduledExecutions.has(step.executionId))
        )
          return true;
        pending.push(dependency);
      }
    }
    return false;
  }

  /** 動いていて、反応も途切れていない担当がいるか。いなければ、待っていても進まないかもしれない。 */
  hasRespondingWorkers(taskId: string, requesterAgentId?: string): boolean {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return false;
    const atWork = this.workersAtWork(taskId, true, requesterAgentId);
    return this.persistence
      .getTeamSnapshot(team.id)
      .agents.some(
        (agent) =>
          atWork.has(agent.id) && agent.state === 'busy' && this.quietSinceMs(agent) === null,
      );
  }

  /** 今動いている担当の人数。停止の後に「担当 n 人は動いています」と知らせるため。 */
  countRunningWorkers(taskId: string): number {
    return this.workersAtWork(taskId, true).size;
  }

  /**
   * Workers at work whose live CLI has gone silent, and since when. Nothing stops them by itself, so
   * whoever waits for their reports is told. A Manager sees only the Workers it hired.
   */
  quietWorkers(
    taskId: string,
    requesterAgentId?: string,
  ): readonly Readonly<{ workerId: string; role: string; sinceMs: number }>[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return [];
    return this.persistence.getTeamSnapshot(team.id).agents.flatMap((agent) => {
      const sinceMs = this.quietSinceMs(agent);
      return sinceMs === null ||
        (requesterAgentId !== undefined && agent.parentAgentId !== requesterAgentId)
        ? []
        : [{ workerId: agent.id, role: agent.role, sinceMs }];
    });
  }

  /** 見込みを過ぎた仕事のうち、頼んだ側へまだ知らせていない物。1 つの仕事につき 1 回だけ返す。 */
  takeOverdueWork(
    taskId: string,
    requesterAgentId?: string,
  ): readonly Readonly<{
    executionId: string;
    workerId: string;
    expectedMinutes: number | null;
  }>[] {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return [];
    return this.persistence
      .takeOverdueTeamExecutions(team.id, requesterAgentId ?? team.leaderAgentId, this.isoNow())
      .map(({ id, assigneeAgentId, expectedMinutes }) => ({
        executionId: id,
        workerId: assigneeAgentId,
        expectedMinutes,
      }));
  }

  /** 見込みのある仕事だけ、動いている時間を数える。過ぎた時は画面と、自動の続きに知らせる。 */
  private startExpectedTime(
    taskId: string,
    teamId: string,
    executionId: string | undefined,
  ): ExpectedTimeClock | null {
    if (executionId === undefined) return null;
    const { expectedMinutes, overdueAt } = this.persistence.getTeamExecution(executionId);
    if (expectedMinutes === null || overdueAt !== null) return null;
    return new ExpectedTimeClock((workedMs) => {
      try {
        if (this.persistence.addTeamExecutionWorkedTime(executionId, workedMs, this.isoNow()))
          this.emit(taskId, teamId);
      } catch (error) {
        // 数えられなくても、担当の実行は続ける。
        secureLogger.warn('Expected time could not be recorded', {
          executionId,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    });
  }

  private quietSinceMs(agent: Pick<AgentRecord, 'id' | 'state'>): number | null {
    return agent.state === 'busy'
      ? (this.transientWorkerActivity.get(agent.id)?.quietSinceMs ?? null)
      : null;
  }

  /** Completion gate for a Team Leader. A hired Worker that was never assigned is unfinished too:
   * the Leader must formally assign it, stop it, or wait for its execution to become terminal.
   * With `progressingOnly`, work parked until a person resumes it does not hold the Leader back: the
   * Leader cannot finish it, so it says why and ends. */
  hasUnfinishedTeamWork(taskId: string, options: { progressingOnly?: boolean } = {}): boolean {
    const team = this.persistence.getTeamByTask(taskId);
    if (team === null) return false;
    const executions = this.persistence.listTeamExecutions(team.id);
    const unfinished = executions.filter(
      ({ state }) => !['completed', 'failed', 'canceled'].includes(state),
    );
    const parked =
      options.progressingOnly === true
        ? unfinished.filter((execution) => this.isParkedForResume(execution))
        : [];
    if (unfinished.length > parked.length) return true;
    const parkedWorkers = new Set(parked.map(({ assigneeAgentId }) => assigneeAgentId));
    // 途中の工程を終えた担当は、Mission 全体が終わるまで `waiting` のまま。作業を受けたことがある
    // ので、「割り当てていない担当」には数えない。
    const assignedWorkers = new Set(
      options.progressingOnly === true
        ? executions.map(({ assigneeAgentId }) => assigneeAgentId)
        : [],
    );
    return this.persistence
      .getTeamSnapshot(team.id)
      .agents.some(
        ({ id, kind, state }) =>
          kind === 'worker' &&
          !['done', 'failed', 'stopped'].includes(state) &&
          !(state === 'busy' ? parkedWorkers : assignedWorkers).has(id),
      );
  }

  private async dispatchWithRetry(
    teamId: string,
    leader: AgentRecord,
    worker: AgentRecord,
    messageId: string,
    seq: number,
    content: string,
    teamTaskId: string,
    doneCriteria: readonly string[],
    executionId?: string,
    attemptId?: string,
    workspacePath?: string,
    accessMode: TeamExecutionAccess = 'read-only',
    workspaceSet?: RuntimeWorkspaceSet,
    budget?: TeamExecutionBudgetScope,
    contentParts?: readonly string[],
  ): Promise<{
    /** Already judged against `doneCriteria`: unmet criteria turn a success into a failure. */
    value: WorkerCompletion;
    doneEvidence: WorkerDoneEvidence[];
    simulated: boolean;
    usage: WorkerRuntimeResult['usage'];
    resolution: WorkerRuntimeResult['resolution'];
    providerUsage: WorkerRuntimeResult['providerUsage'];
    changedFiles: readonly string[];
  }> {
    let lastError: unknown;
    let lastChangedFiles: readonly string[] = [];
    for (let attempt = 1; attempt <= 1; attempt += 1) {
      if (attempt === 1) {
        const message = this.persistence
          .getTeamSnapshot(teamId)
          .messages.find(({ id }) => id === messageId);
        if (message === undefined) throw new Error('Team message not found');
        if (message.state === 'persisted')
          this.persistence.transitionTeamMessageState(messageId, 'dispatching');
        else if (message.state !== 'dispatching')
          throw new Error(`Team message cannot be dispatched from ${message.state}`);
      }
      const delivery = this.persistence.transitionTeamDelivery({
        messageId,
        to: 'dispatched',
        now: this.isoNow(),
      });
      const envelope = buildTeamEnvelope({
        teamId,
        messageId,
        sourceAgentId: leader.id,
        targetAgentId: worker.id,
        sourceKind: leader.kind,
        targetKind: 'worker',
        seq,
        attempt: delivery.attempt,
        issuedAt: this.isoNow(),
      });
      const priorConversation = priorConversationForAgent(
        this.persistence.getTeamSnapshot(teamId),
        worker.id,
        seq,
      );
      const changedFiles = new Set<string>();
      const usageRecorder =
        attemptId === undefined
          ? undefined
          : new TeamAttemptUsageRecorder(this.persistence, attemptId);
      if (usageRecorder !== undefined) this.runningUsage.add(usageRecorder);
      const run: WorkerRun | undefined =
        budget === undefined
          ? undefined
          : {
              teamId,
              workerId: worker.id,
              executionId: executionId ?? null,
              budget,
              repeats: new TeamRepeatGuard(),
              runningTools: 0,
              stopReason: null,
              refused: false,
              stopping: false,
              continues: false,
            };
      if (run !== undefined) this.workerRuns.set(worker.id, run);
      const clock = this.startExpectedTime(leader.taskId, teamId, executionId);
      const watch = this.startWatch(leader.taskId, teamId, executionId);
      if (watch !== null) this.workerWatches.set(worker.id, watch);
      try {
        // Enter running before invoking the runtime so adapters that do not emit the optional
        // accepted event still follow the durable task lifecycle. An accepted event is then an
        // idempotent acknowledgement, not the only source of truth for execution start.
        this.persistence.transitionTeamTask(teamTaskId, 'running', this.isoNow());
        let lastProgressWriteMs = 0;
        const result = await executeWithWatchdog({
          execute: (observe, signal, onApprovalWait) =>
            this.runtime.execute({
              worker,
              envelope,
              content,
              ...(contentParts === undefined ? {} : { contentParts }),
              accessMode,
              ...(executionId === undefined ? {} : { executionId }),
              ...(workspacePath === undefined ? {} : { workspacePath }),
              ...(workspaceSet === undefined ? {} : { workspaceSet }),
              priorConversation,
              doneCriteria,
              signal,
              onApprovalWait: () => {
                const endWait = onApprovalWait();
                const endPause = clock?.pause();
                const endWatch = watch?.pause();
                return () => {
                  endWait();
                  endPause?.();
                  endWatch?.();
                };
              },
              onEvent: (event) => {
                if (event.type === 'usage') {
                  usageRecorder?.observe(event);
                  budget?.observe(event);
                  this.checkLimits(teamId);
                  return;
                }
                observe(event);
                watch?.observe(event);
                const direct = this.directOwners.get(worker.id);
                if (
                  executionId === undefined &&
                  (direct?.messageId !== messageId || direct.cancelled)
                )
                  return;
                if (event.type === 'fileChange')
                  for (const change of event.changes) changedFiles.add(change.path);
                if (
                  event.type !== 'heartbeat' &&
                  event.type !== 'quiet' &&
                  attemptId !== undefined
                ) {
                  const nowMs = this.now().getTime();
                  if (
                    lastProgressWriteMs === 0 ||
                    nowMs - lastProgressWriteMs >= 5_000 ||
                    event.type === 'completed'
                  ) {
                    this.persistence.touchTeamAttemptProgress(attemptId, this.isoNow());
                    lastProgressWriteMs = nowMs;
                  }
                }
                this.handleWorkerActivity(leader.taskId, teamId, worker.id, teamTaskId, event);
              },
            }),
          hardTimeoutMs: this.deliveryTimeoutMs,
          stop: () => this.runtime.stop(worker.id),
        });
        assertEnvelopeMatchesClaims(envelope, result.claims ?? {});
        // Every caller acts on this verdict, so it is taken here, before any of them integrates
        // a workspace or moves a task, attempt or execution to a terminal state (issue #550).
        const judged = judgeWorkerCompletion(
          doneCriteria,
          workerCompletionSchema.parse(result.completion),
          {
            write: accessMode === 'workspace-write',
            hasScreen: desktopControlWorker(leader.taskId, worker.id) !== undefined,
          },
        );
        if (run !== undefined && run.stopReason !== null) {
          run.stopping = true;
          if (run.refused || judged.completion.status !== 'succeeded')
            this.adoptLimitStop(run, attemptId ?? null);
          else if (executionId !== undefined) this.dropLimitStop(executionId);
        }
        return {
          value: judged.completion,
          doneEvidence: judged.doneEvidence,
          simulated: result.simulated === true,
          usage: result.usage,
          resolution: result.resolution,
          providerUsage: usageRecorder?.providerUsage() ?? result.providerUsage,
          changedFiles: [...changedFiles],
        };
      } catch (error) {
        lastError = error;
        lastChangedFiles = [...changedFiles];
        if (executionId === undefined) {
          const direct = this.directOwners.get(worker.id);
          if (direct?.messageId !== messageId || direct.cancelled) break;
          // 直接の依頼は続きから始められないので、理由を残して終える。
          if (run !== undefined && run.stopReason !== null && directRuntimeStopConfirmed(error))
            lastError = new Error(
              run.stopReason === 'repeated_operation'
                ? DIRECT_REPEAT_MESSAGE
                : DIRECT_LIMIT_MESSAGE,
            );
        }
        if (run !== undefined) this.adoptLimitStop(run, attemptId ?? null);
        // A deliberate steer/cancel stops the current Runtime call. That is an execution-control
        // outcome, not a transport timeout; let handleRequestedInterruption settle delivery with
        // the correct steer (acked) or cancel (failed) semantics.
        if (executionId !== undefined && this.executionInterruptions.has(executionId)) break;
        this.persistence.transitionTeamDelivery({
          messageId,
          to: 'timedOut',
          now: this.isoNow(),
          error: error instanceof Error ? error.message : 'worker timeout',
        });
        if (
          worker.writeCapable ||
          (error instanceof WorkerRuntimeControlError && error.code === 'stop_unconfirmed')
        )
          break;
        break;
      } finally {
        clock?.stop();
        watch?.stop();
        if (watch !== null && this.workerWatches.get(worker.id) === watch)
          this.workerWatches.delete(worker.id);
        if (usageRecorder !== undefined) {
          usageRecorder.finish();
          this.runningUsage.delete(usageRecorder);
        }
        if (run !== undefined && this.workerRuns.get(worker.id) === run)
          this.workerRuns.delete(worker.id);
      }
    }
    const failure = lastError instanceof Error ? lastError : new Error('Worker delivery failed');
    if (lastChangedFiles.length > 0)
      this.dispatchFailureChangedFiles.set(failure, lastChangedFiles);
    throw failure;
  }

  /**
   * A write execution whose isolation Main finds unchanged from its base did not write, whatever
   * it reported (issue #550). Main reads the isolation itself, so what an earlier Attempt of the
   * same execution left there (a resume or a steer reuses it) counts as written. Called once the
   * runtime returned and before anything is integrated or saved. A Manager may instead meet the
   * request through the Workers it delegates to, whose writes land in their own isolations, but
   * only when one of those writes completed (issue #587). The simulation is exempt, since it writes
   * nothing. A write execution with nothing Main can read fails.
   */
  private async requireWorkspaceWrite<
    T extends { value: WorkerCompletion; doneEvidence: WorkerDoneEvidence[]; simulated: boolean },
  >(
    dispatched: T,
    input: {
      worker: AgentRecord;
      accessMode: TeamExecutionAccess;
      executionId: string;
      worktree: TeamMissionWorktreeRecord | null;
      isolation: TeamExecutionIsolationRecord | null;
    },
  ): Promise<T> {
    if (
      dispatched.value.status !== 'succeeded' ||
      input.accessMode !== 'workspace-write' ||
      dispatched.simulated
    )
      return dispatched;
    const worktrees =
      input.worktree !== null
        ? [{ worktreeId: input.executionId, baseHead: input.worktree.baseHead }]
        : (input.isolation?.repositories ?? [])
            .filter(({ state }) => state === 'active')
            .map(({ ordinal, baseHead }) => ({
              worktreeId: isolationWorktreeId(input.executionId, ordinal),
              baseHead,
            }));
    // Should never happen, since a write execution cannot start without them. If it does, Main
    // cannot confirm the write, so the run fails through the same path as other preparation
    // failures (quarantine, no integration, no retry for a write Worker) rather than succeeding.
    if (this.worktreeManager === undefined || worktrees.length === 0)
      throw new Error(
        '書き込み実行の作業場所をMainが確かめられないため、変更を統合せず失敗として記録しました。',
      );
    for (const worktree of worktrees)
      if (await this.worktreeManager.hasChangesFromBase({ agentId: input.worker.id, ...worktree }))
        return dispatched;
    if (
      input.worker.canDelegate &&
      this.completedDelegatedWrite(input.worker.id, input.executionId)
    )
      return dispatched;
    return { ...dispatched, value: workerWriteNotAttempted(dispatched.value), doneEvidence: [] };
  }

  /**
   * Whether a write execution this Manager assigned while running `executionId` has completed
   * (issue #587). Children assigned by an earlier Attempt of this execution (a resume or a steer)
   * count, as that Attempt's own writes would. A real (not simulated) write child completes only
   * after passing this same check itself.
   */
  private completedDelegatedWrite(managerId: string, executionId: string): boolean {
    const { teamId } = this.persistence.getTeamExecution(executionId);
    const children = new Set(
      this.persistence
        .listTeamExecutions(teamId)
        .filter(
          (child) =>
            child.createdByAgentId === managerId &&
            child.accessMode === 'workspace-write' &&
            child.state === 'completed',
        )
        .map(({ id }) => id),
    );
    if (children.size === 0) return false;
    return (
      this.findManagerAssignment(teamId, managerId, (child, running) =>
        running === executionId && children.has(child) ? true : undefined,
      ) ?? false
    );
  }

  /**
   * Calls `visit` with each execution `managerId` assigned, in order, and the execution the Manager
   * was running when it assigned it, until `visit` returns a value (issue #587). No record links a
   * child execution to the execution it was assigned from, so Main replays the Team's activity log,
   * whose `seq` orders every event in the Team. A Manager assigns a write only while running a
   * write execution (a Manager outside one may delegate reads only), and each run starts with an
   * `attempt_started` of its Attempt, the run that resumes after a rate-limit wait included. So the
   * execution a child was assigned from is the one whose `attempt_started` the Manager last had
   * before the child's `task_assigned`. Attempt times cannot say this: an execution waiting out a
   * rate limit keeps its Attempt open and frees the Manager for another execution.
   */
  private findManagerAssignment<T>(
    teamId: string,
    managerId: string,
    visit: (child: string, running: string | null) => T | undefined,
  ): T | undefined {
    // The execution whose run the Manager last started at this point of the log.
    let running: string | null = null;
    for (let afterSeq = 0; ;) {
      const page = this.persistence.listTeamV2Activity(teamId, afterSeq, ACTIVITY_REPLAY_PAGE);
      for (const activity of page) {
        if (activity.type === 'attempt_started' && activity.subjectAgentId === managerId)
          running = activity.executionId;
        else if (
          activity.type === 'task_assigned' &&
          activity.actorAgentId === managerId &&
          activity.executionId !== null
        ) {
          const found = visit(activity.executionId, running);
          if (found !== undefined) return found;
        }
      }
      if (page.length < ACTIVITY_REPLAY_PAGE) return undefined;
      afterSeq = page.at(-1)!.seq;
    }
  }

  /** Assignment ancestry survives steer/resume; changing the instruction cannot widen its scope. */
  private assertManagerGraphScope(
    teamId: string,
    requesterAgentId: string | null,
    writableExecutionIds: readonly string[],
  ): void {
    if (requesterAgentId === null || writableExecutionIds.length === 0) return;
    for (const execution of this.persistence.listTeamExecutions(teamId)) {
      if (execution.assigneeAgentId !== requesterAgentId || execution.state !== 'running') continue;
      const scope = this.graphScopeExecutionId(execution.id);
      if (
        scope !== null &&
        writableExecutionIds.some((id) => this.graphScopeExecutionId(id) !== scope)
      )
        throw new Error('Graph Manager cannot change work from another Graph scope');
    }
  }

  /**
   * The Graph step execution whose agreed write scope binds `executionId`'s changes (issue #606):
   * its own when it is a Graph step. Otherwise, when a Manager assigned it, the scope of the
   * execution that Manager was running at the time, up through nested Managers, since a step's
   * Manager may have its Workers write for the step through `team_assign_task` or
   * `team_assign_mission`. null when no Graph step assigned the work, directly or through Managers.
   */
  private graphScopeExecutionId(executionId: string): string | null {
    const visited = new Set<string>();
    for (let current: string | null = executionId; current !== null;) {
      if (visited.has(current)) return null;
      visited.add(current);
      if (this.persistence.getTeamMissionForExecution(current)?.mode === 'graph') return current;
      const child: string = current;
      const { teamId, createdByAgentId } = this.persistence.getTeamExecution(child);
      // A Leader runs no Attempt, so nothing it assigned is found in the log.
      if (this.persistence.getTeam(teamId).leaderAgentId === createdByAgentId) return null;
      current =
        this.findManagerAssignment<string | null>(teamId, createdByAgentId, (assigned, running) =>
          assigned === child ? running : undefined,
        ) ?? null;
    }
    return null;
  }

  /**
   * After a person resumed a stopped integration and it succeeded, tells the Leader so with a new
   * report (issue #852): the earlier blocked report said the execution would not complete. The
   * integration is already committed, so a report that cannot be written does not undo it.
   */
  private reportResumedIntegration(
    teamId: string,
    executionId: string,
    attemptId: string,
    report: WorkerReport,
  ): void {
    const execution = this.persistence.getTeamExecution(executionId);
    const agents = this.persistence.getTeamSnapshot(teamId).agents;
    const leader = agents.find(({ id }) => id === execution.createdByAgentId);
    const worker = agents.find(({ id }) => id === execution.assigneeAgentId);
    if (leader === undefined || worker === undefined) return;
    try {
      this.persistWorkerResult(
        teamId,
        worker,
        leader,
        integrationResumedCompletion(report),
        executionId,
        attemptId,
      );
    } catch {
      // Best effort: the execution is completed either way and the Team view shows it.
    }
  }

  private persistWorkerResult(
    teamId: string,
    worker: AgentRecord,
    leader: AgentRecord,
    completion: WorkerCompletion,
    executionId?: string,
    attemptId?: string,
  ): void {
    const result = this.persistence.createTeamMessage({
      teamId,
      sourceAgentId: worker.id,
      targetAgentId: leader.id,
      content: workerResultMessageContent(completion),
      ...(executionId === undefined ? {} : { executionId }),
      ...(attemptId === undefined ? {} : { attemptId }),
    });
    this.persistence.createTeamDelivery({ messageId: result.id, now: this.isoNow() });
    this.persistence.transitionTeamMessageState(result.id, 'dispatching');
    this.persistence.transitionTeamDelivery({
      messageId: result.id,
      to: 'dispatched',
      now: this.isoNow(),
    });
    this.persistence.transitionTeamMessageState(result.id, 'delivered');
    this.persistence.transitionTeamDelivery({
      messageId: result.id,
      to: 'acked',
      now: this.isoNow(),
    });
  }

  private isTerminalWorkerReport(message: TeamSnapshot['messages'][number]): boolean {
    if (message.executionId === null || message.attemptId === null) {
      try {
        return workerCompletionSchema.safeParse(JSON.parse(message.content)).success;
      } catch {
        return false;
      }
    }
    const execution = this.persistence.getTeamExecution(message.executionId);
    const attempt = this.persistence.getTeamAttempt(message.attemptId);
    return (
      execution.assigneeAgentId === message.sourceAgentId &&
      execution.createdByAgentId === message.targetAgentId &&
      attempt.executionId === execution.id &&
      // `waiting_resume` is terminal until a person resumes it: an integration that stopped or a
      // failed Mission step reports to the Leader then, and the wait must deliver it (issue #852).
      ['completed', 'failed', 'canceled', 'waiting_resume'].includes(execution.state) &&
      ['completed', 'failed', 'canceled', 'interrupted'].includes(attempt.state)
    );
  }

  // Idempotent post-completion work of a Graph integration step: drop the hold, settle the
  // participating Workers, and finish the Team. Safe to repeat after a partial failure.
  private reconcileGraphStepFinish(
    teamId: string,
    graph: { plan: { steps: readonly { workerId: string }[] } },
    execution: { assigneeAgentId: string },
    reservationIds: readonly string[],
    missionState: string,
  ): void {
    for (const id of reservationIds) this.persistence.deleteGraphIntegrationHold(id);
    const executions = this.persistence.listTeamExecutions(teamId);
    const participants = new Set(graph.plan.steps.map(({ workerId }) => workerId));
    for (const agent of this.persistence.getTeamSnapshot(teamId).agents) {
      if (!participants.has(agent.id) || !['ready', 'waiting'].includes(agent.state)) continue;
      if (
        executions.some(
          (other) =>
            other.assigneeAgentId === agent.id &&
            !['completed', 'failed', 'canceled'].includes(other.state),
        )
      )
        continue;
      if (agent.id === execution.assigneeAgentId || missionState === 'completed')
        this.persistence.setWorkerCurrentActivity(agent.id, null, this.isoNow());
      if (missionState === 'completed' && agent.state === 'waiting')
        this.persistence.transitionWorkerState(agent.id, 'done');
    }
    if (missionState === 'completed') this.finalizeTeamIfWorkersTerminal(teamId, true);
  }

  /**
   * Refuses to hire into a failed Team while its failed run left something unsettled (issue
   * #1269): the records `listFailedTeamRehireBlockers` reads, and a Worker whose process may still
   * run although it is recorded as ended. The refusal names each of them, for the Leader and the
   * user to settle; the Team stays failed.
   */
  private assertFailedTeamRehireable(teamId: string, hiringAgentId: string | null): void {
    const blockers = [...this.persistence.listFailedTeamRehireBlockers(teamId, hiringAgentId)];
    const unsettled = this.persistence
      .getTeamSnapshot(teamId)
      .agents.filter(
        ({ id, kind }) =>
          kind === 'worker' &&
          id !== hiringAgentId &&
          this.runtime.hasUnsettledWorker?.(id) === true,
      ).length;
    if (unsettled > 0) blockers.push({ kind: 'unsettled_workers', count: unsettled });
    if (blockers.length > 0) throw new TeamRehireBlockedError(blockers);
  }

  private finalizeTeamIfWorkersTerminal(teamId: string, resumeWindingDown = false): void {
    const snapshot = this.persistence.getTeamSnapshot(teamId);
    const workers = snapshot.agents.filter(({ kind }) => kind === 'worker');
    // A repeated Graph finish may find a Team an earlier call left in winding_down.
    const resuming = resumeWindingDown && snapshot.team.state === 'winding_down';
    if (
      (snapshot.team.state !== 'active' && !resuming) ||
      workers.length === 0 ||
      workers.some(({ state }) => !['done', 'failed', 'stopped'].includes(state))
    )
      return;
    if (workers.some(({ state }) => state === 'failed')) {
      this.persistence.transitionTeamState(teamId, 'failed');
      this.diagnostic?.({
        event: 'team.failed',
        taskId: snapshot.team.taskId,
        teamId,
        status: 'failed',
      });
      return;
    }
    if (!resuming) this.persistence.transitionTeamState(teamId, 'winding_down');
    this.persistence.transitionTeamState(teamId, 'completed');
    this.diagnostic?.({
      event: 'team.completed',
      taskId: snapshot.team.taskId,
      teamId,
      status: 'completed',
    });
  }

  private releaseReservations(reservations: readonly TeamBudgetReservationRecord[]): void {
    const reserved = reservations.filter(({ state }) => state === 'reserved').map(({ id }) => id);
    if (reserved.length === 0) return;
    try {
      this.persistence.releaseTeamBudget({ reservationIds: reserved, now: this.isoNow() });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('settled -> released')) throw error;
    }
  }

  private detail(teamId: string): TeamDetail {
    const snapshot = this.persistence.getTeamSnapshot(teamId);
    const waitingWorkers = new Set(this.executionScheduler.snapshot().waitingWorkerExecutionIds);
    const executions = this.persistence.listTeamExecutions(teamId);
    const waitingByWorker = new Map<string, number>();
    for (const execution of executions)
      if (waitingWorkers.has(execution.id))
        waitingByWorker.set(
          execution.assigneeAgentId,
          (waitingByWorker.get(execution.assigneeAgentId) ?? 0) + 1,
        );
    const lifecycles = this.persistence.listTeamWorkerLifecycles(teamId);
    const limits = this.limitSummaries(teamId, executions);
    const unverified = this.persistence.listUnverifiedTeamCriteria(teamId);
    const asking = new Set(
      this.persistence.teamMail.openQuestions(teamId).map(({ sourceAgentId }) => sourceAgentId),
    );
    const stalled = this.persistence.teamMail.stalledExecutions(teamId);
    const dependencies = this.persistence.getTeamDependencyViews(teamId);
    const reviews = teamReviews(this.persistence.listTeamExecutionReviews(teamId));
    const repeatedlyFailed = repeatedlyFailedExecutionIds(
      this.persistence.listTeamTries(teamId),
      this.persistence.listTeamContinuations(teamId),
    );
    return teamDetailSchema.parse({
      team: snapshot.team,
      workers: snapshot.agents.map((agent) => {
        const lifecycle = lifecycles.get(agent.id);
        return { ...this.workerSummary(agent), ...(lifecycle === undefined ? {} : { lifecycle }) };
      }),
      messages: snapshot.messages.map((message) =>
        this.messageSummaryFromSnapshot(snapshot, message.id),
      ),
      executions: executions.map((execution) => ({
        ...(() => {
          const latestAttempt = this.persistence.listTeamAttempts(execution.id).at(-1) ?? null;
          const terminalReason = latestAttempt?.terminalReason ?? null;
          const mission = this.persistence.getTeamMissionForExecution(execution.id);
          const missionStep =
            mission?.steps.find(({ executionId }) => executionId === execution.id) ?? null;
          const isolation = this.executionIsolationSummary(execution.id);
          const retainedWorktreeIntegrations = this.retainedWorktreeIntegrationSummary(
            snapshot.team.taskId,
            teamId,
            execution.id,
            isolation,
          );
          return {
            attemptStartReason: latestAttempt?.startReason ?? null,
            lastProgressAt: latestAttempt?.lastProgressAt ?? null,
            // Graph interruptions retain a full reason; the IPC summary is a bounded preview.
            terminalReason:
              terminalReason !== null && terminalReason.length > 128
                ? `${terminalReason.slice(0, 127).replace(/[\uD800-\uDBFF]$/u, '')}…`
                : terminalReason,
            missionId: mission?.id ?? null,
            missionStepOrdinal: missionStep?.ordinal ?? null,
            missionStepCount: mission?.steps.length ?? null,
            worktree: this.missionWorktreeSummary(execution.id),
            isolation,
            ...(retainedWorktreeIntegrations === null ? {} : { retainedWorktreeIntegrations }),
          };
        })(),
        id: execution.id,
        teamId: execution.teamId,
        assigneeAgentId: execution.assigneeAgentId,
        createdByAgentId: execution.createdByAgentId,
        accessMode: execution.accessMode,
        state: execution.state,
        instructionPreview:
          execution.instruction.content.length <= 500
            ? execution.instruction.content
            : `${execution.instruction.content.slice(0, 499)}…`,
        instructionRevision: execution.instruction.revision,
        queueOrdinal: execution.queueOrdinal,
        queueReason:
          execution.state === 'queued' && this.waitsForTeamLimit(execution)
            ? 'budget'
            : execution.queueReason,
        ...limits.execution(execution),
        ...(unverified.has(execution.id)
          ? { unverifiedCriteria: unverified.get(execution.id) }
          : {}),
        ...(dependencies.has(execution.id) ? { dependsOn: dependencies.get(execution.id) } : {}),
        ...(execution.expectedMinutes === null
          ? {}
          : { expectedMinutes: execution.expectedMinutes }),
        ...(repeatedlyFailed.has(execution.id)
          ? { repeatedFailure: repeatedlyFailed.get(execution.id) }
          : {}),
        ...(execution.state === 'running' && execution.overdueAt !== null
          ? { overdue: true as const }
          : {}),
        ...(execution.state === 'running' && asking.has(execution.assigneeAgentId)
          ? { awaitingAnswer: true as const }
          : {}),
        ...(stalled.has(execution.id) ? { noMovement: true as const } : {}),
        ...(reviews.has(execution.id) ? { review: reviews.get(execution.id) } : {}),
        waitingForWorker: waitingWorkers.has(execution.id),
        ...(() => {
          const waitingForResource = this.executionScheduler.waitingForResource(execution.id);
          return waitingForResource === null ? {} : { waitingForResource };
        })(),
        workerQueueDepth: waitingByWorker.get(execution.assigneeAgentId) ?? 0,
        connectionId: execution.modelSelection.connectionId,
        requestedModel: execution.modelSelection.requestedModel,
        assignedAt: execution.assignedAt,
        queuedAt: execution.queuedAt,
        startedAt: execution.startedAt,
        completedAt: execution.completedAt,
        updatedAt: execution.updatedAt,
      })),
      missions: this.persistence
        .listTeamMissions(teamId)
        .map((mission) => this.missionSummary(mission)),
      activities: this.persistence
        .listLatestTeamV2Activity(teamId, 200)
        .map((activity) => this.activitySummary(snapshot, activity)),
      budgets: this.persistence.getTeamBudgetStatus(teamId),
      limits: limits.team,
    });
  }

  /** 画面に見せる、上限と使った量。 */
  private limitSummaries(
    teamId: string,
    executions: readonly TeamExecutionRecord[],
  ): {
    team: TeamLimits;
    execution(execution: TeamExecutionRecord): { limit?: TeamExecutionLimit };
  } {
    const view = this.limitView(teamId);
    const { budget, bounded, concurrency } = view.record;
    const unknown = new Set(
      this.persistence.listTeamExecutionsWithUnknownUsage(teamId, teamUsageCountedFrom(budget)),
    );
    for (const run of this.workerRuns.values())
      if (run.teamId === teamId && run.executionId !== null && run.budget.unknown())
        unknown.add(run.executionId);
    const amounts = (purpose: string | null, field: 'used' | 'limit') =>
      perTeamLimitKind((kind) => view.level(purpose, kind)[field]);
    const raiseTo = (purpose: string | null) =>
      perTeamLimitKind((kind) => {
        const { base, limit, used } = view.level(purpose, kind);
        return view.enforced && used >= limit ? nextTeamLimit(base, limit, used) : limit;
      });
    const stops = new Map(
      executions.map((execution) => [
        execution.id,
        this.persistence.getTeamLimitStop(execution, view),
      ]),
    );
    const next = switchedTeamBudget(budget, { at: '', team: NO_TEAM_USAGE, work: {} });
    const legacyTimeMs = (scope: 'team' | 'worker') =>
      this.persistence
        .getTeamBudgetStatus(teamId)
        .find((status) => status.scope === scope && status.kind === 'timeMs')?.cap ??
      DEFAULT_TEAM_BUDGET_LIMITS[scope].timeMs;
    return {
      team: {
        rule: view.rule,
        bounded,
        used: amounts(null, 'used'),
        limit: amounts(null, 'limit'),
        workLimit: perTeamLimitKind((kind) => baseTeamLimit(budget, 'work', kind, concurrency)),
        incomplete: unknown.size > 0,
        reached: this.isTeamLimitReached(teamId)
          ? {
              kinds: [...view.over(null)],
              raiseTo: view.rule === 2 ? raiseTo(null) : null,
              waitingExecutions: executions.filter((execution) => this.waitsForTeamLimit(execution))
                .length,
            }
          : null,
        stoppedExecutions:
          [...stops.values()].filter((stop) => stop?.scope === 'team').length +
          this.runsEndingAtTeamLimit(teamId).length,
        switchTo:
          view.rule === 2
            ? null
            : {
                limit: perTeamLimitKind((kind) => baseTeamLimit(next, 'team', kind, concurrency)),
                workLimit: perTeamLimitKind((kind) =>
                  baseTeamLimit(next, 'work', kind, concurrency),
                ),
                currentTimeMs: legacyTimeMs('team'),
                currentWorkTimeMs: legacyTimeMs('worker'),
              },
      },
      execution: (execution) => {
        const stop = stops.get(execution.id) ?? null;
        if (view.rule !== 2 && stop === null) return {};
        const purpose = teamExecutionPurpose(execution.id);
        return {
          limit: {
            used: amounts(purpose, 'used'),
            limit: amounts(purpose, 'limit'),
            incomplete: unknown.has(execution.id),
            stopped:
              stop === null
                ? null
                : {
                    ...stop,
                    raiseTo: raiseTo(purpose),
                    blockedReason: this.continueBlockedReason(execution, stop.scope),
                  },
          },
        };
      },
    };
  }

  /** 合計の上限で始められない作業があることを、待っている Agent に知らせる文。無ければ `null`。 */
  teamLimitNotice(taskId: string): string | null {
    const team = this.persistence.getTeamByTask(taskId);
    return team !== null &&
      this.persistence
        .listTeamExecutions(team.id)
        .some(
          ({ id, state }) => state === 'queued' && this.waitsForTeamLimit({ id, teamId: team.id }),
        )
      ? TEAM_LIMIT_WAITING_NOTICE
      : null;
  }

  private missionSummary(mission: TeamMissionRecord): TeamMissionSummary {
    const graph =
      mission.mode === 'graph' ? this.persistence.getGraphTeamMission(mission.id) : null;
    return {
      mode: mission.mode,
      ...(graph ? { graph: { id: graph.graphId, semanticRevision: graph.semanticRevision } } : {}),
      id: mission.id,
      teamId: mission.teamId,
      createdByAgentId: mission.createdByAgentId,
      state: mission.state,
      objective: mission.objective,
      doneCriteria: [...mission.doneCriteria],
      currentStepOrdinal: mission.currentStepOrdinal,
      steps: mission.steps.map((step) => {
        const execution = this.persistence.getTeamExecution(step.executionId);
        const dispatch = this.persistence.getTeamExecutionDispatch(step.executionId);
        const mapping = graph?.steps.find((item) => item.executionId === step.executionId);
        const { owner, hold } = mapping
          ? this.graphIntegrationHoldFor(mission.id, step.executionId)
          : { owner: null, hold: null };
        // A resumed step holds `waiting_resume` until the scheduler admits it, so the UI would
        // otherwise show "再開待ち" with a button that now refuses — say it is already resumed.
        const stepResumePending =
          execution.state === 'waiting_resume' && this.graphScheduledExecutions.has(execution.id);
        return {
          ...(mapping
            ? {
                graph: {
                  key: mapping.key,
                  nodeId: mapping.nodeId,
                  dependsOn: graph?.plan.steps.find(({ key }) => key === mapping.key)?.dependsOn,
                  generation: mapping.generation,
                  resourceState: owner?.state ?? null,
                  waitReason:
                    execution.state === 'queued' || stepResumePending
                      ? (this.graphWaitReasons.get(execution.id) ?? null)
                      : null,
                  stepResumePending,
                  stepResumeAvailable:
                    !['completed', 'failed', 'canceled'].includes(mission.state) &&
                    execution.state === 'waiting_resume' &&
                    hold === null &&
                    !stepResumePending,
                  workspaceReviewRequired: Boolean(
                    this.persistence.getTeamMissionWorktree(execution.id) ||
                    this.persistence.getTeamExecutionIsolation(execution.id),
                  ),
                  integrationResumeAvailable:
                    !['completed', 'failed', 'canceled'].includes(mission.state) &&
                    execution.state === 'waiting_resume' &&
                    hold !== null &&
                    !hold.integrationActive,
                },
              }
            : {}),
          ordinal: step.ordinal,
          executionId: step.executionId,
          workerId: execution.assigneeAgentId,
          objective: execution.instruction.content,
          doneCriteria: [...dispatch.doneCriteria],
          access: step.access,
          state: execution.state,
          checkpoint: step.checkpoint,
          worktree: this.missionWorktreeSummary(step.executionId),
        };
      }),
      createdAt: mission.createdAt,
      updatedAt: mission.updatedAt,
      completedAt: mission.completedAt,
    };
  }

  private async prepareMissionWorktree(
    taskId: string,
    executionId: string,
    agentId: string,
  ): Promise<TeamMissionWorktreeRecord> {
    if (this.worktreeManager === undefined)
      throw new Error('workspace-write Mission requires Worker worktree support');
    const repoPath = this.persistence.getWorkspace(taskId);
    if (repoPath === null) throw new Error('workspace-write Mission requires a Git workspace');
    const existing = this.persistence.getTeamMissionWorktree(executionId);
    if (existing !== null) {
      if (existing.agentId !== agentId || existing.repoPath !== repoPath)
        throw new Error('Persisted Mission worktree identity does not match execution');
      if (existing.state === 'cleaned')
        throw new Error('A cleaned Mission worktree cannot be executed again');
      return existing.state === 'active'
        ? existing
        : this.persistence.updateTeamMissionWorktree({
            executionId,
            to: 'active',
            reason: null,
            now: this.isoNow(),
          });
    }
    const manager = this.worktreeManager;
    const { head } = await this.outsideIntegration([repoPath], () =>
      manager.requireCleanBase(repoPath),
    );
    this.assertPreflightNotCanceled(executionId);
    const created = await this.worktreeManager.create({
      agentId,
      worktreeId: executionId,
      repoPath,
      baseRef: head,
    });
    let recorded: TeamMissionWorktreeRecord;
    try {
      recorded = this.persistence.recordTeamMissionWorktree({
        executionId,
        agentId,
        repoPath,
        path: created.path,
        baseHead: created.baseHead,
        now: this.isoNow(),
      });
    } catch (error) {
      await this.worktreeManager.cleanup({ agentId, worktreeId: executionId, repoPath });
      throw error;
    }
    return this.persistence.updateTeamMissionWorktree({
      executionId: recorded.executionId,
      to: 'active',
      now: this.isoNow(),
    });
  }

  private async prepareExecutionIsolation(
    taskId: string,
    executionId: string,
    agentId: string,
  ): Promise<TeamExecutionIsolationRecord> {
    if (this.worktreeManager === undefined)
      throw new Error('workspace-write Mission requires Worker worktree support');
    const existing = this.persistence.getTeamExecutionIsolation(executionId);
    if (existing !== null) {
      if (existing.phase !== 'preparing' && existing.phase !== 'running')
        throw new Error(`Team execution isolation cannot run from ${existing.phase}`);
      if (
        existing.phase === 'running' &&
        existing.roots.every(
          ({ isolatedIdentity, isolatedMutationKey }) =>
            isolatedIdentity !== null && isolatedMutationKey !== null,
        )
      )
        return existing;
      for (const repository of existing.repositories)
        await this.ensurePreflightWorktreeCreated(executionId, {
          agentId,
          worktreeId: isolationWorktreeId(executionId, repository.ordinal),
          repoPath: repository.repoPath,
          baseRef: repository.baseHead,
          recordedPath: repository.worktreePath,
        });
      return this.updateExecutionIsolation({
        executionId,
        phase: 'running',
        roots: await bindIsolatedMutationRoots(existing.roots),
        resumeKind: null,
        reason: null,
        now: this.isoNow(),
      });
    }
    const workspace = this.persistence.getEffectiveWorkspaceSet(taskId);
    const repositories = await this.requireWorkspaceWriteEligibility(taskId);
    this.assertPreflightNotCanceled(executionId);
    const bindings = this.persistence.getEffectiveWorkspaceMutationBindings(taskId);
    const manager = this.worktreeManager;
    const targets = repositories.map((_, index) => ({
      ordinal: index + 1,
      worktreePath: manager.worktreePathFor(isolationWorktreeId(executionId, index + 1)),
    }));
    const canonicalRootPaths = new Map(
      await Promise.all(
        workspace.roots.map(async (root) => [root.rootId, await fsRealpath(root.path)] as const),
      ),
    );
    this.assertPreflightNotCanceled(executionId);
    const rootRecords: TeamExecutionIsolation['roots'] = workspace.roots.map((root) => {
      const canonicalRootPath = canonicalRootPaths.get(root.rootId);
      if (canonicalRootPath === undefined)
        throw new Error(`Workspace root canonical path is unavailable: ${root.label}`);
      const repositoryIndex = repositories.findIndex((candidate) =>
        isPathInsideOrSame(candidate.repoPath, canonicalRootPath),
      );
      const repository = repositories[repositoryIndex];
      const repositoryRecord = targets[repositoryIndex];
      if (repository === undefined || repositoryRecord === undefined)
        throw new Error(`Workspace root is not mapped to a repository: ${root.label}`);
      const binding = bindings.get(root.rootId);
      if (binding === undefined)
        throw new Error(`Workspace root mutation binding is unavailable: ${root.label}`);
      const repositoryRelative = relative(repository.repoPath, canonicalRootPath);
      if (isEscapingRelativePath(repositoryRelative))
        throw new Error(`Workspace root escapes its repository: ${root.label}`);
      return {
        rootId: root.rootId,
        rootLabel: root.label,
        role: root.role,
        repositoryOrdinal: repositoryRecord.ordinal,
        sourcePath: canonicalRootPath,
        isolatedPath: resolve(repositoryRecord.worktreePath, repositoryRelative),
        identity: binding.rootIdentityDigest,
        mutationKey: binding.workspaceKey,
        isolatedIdentity: null,
        isolatedMutationKey: null,
      };
    });
    // Snapshot roots are one-to-one with the selected folders. Take the copy under the
    // integration lock and hand ownership to persistence only once every base exists.
    const snapshots: string[] = [];
    let recorded: TeamExecutionIsolationRecord;
    try {
      const repositoryRecords: TeamExecutionIsolation['repositories'] = [];
      for (const [index, source] of repositories.entries()) {
        const target = targets[index]!;
        let { repoPath, head } = source;
        if (head === null) {
          const { ordinal } = target;
          const id = isolationWorktreeId(executionId, ordinal);
          const root = rootRecords.find(({ repositoryOrdinal }) => repositoryOrdinal === ordinal);
          if (!root || root.sourcePath !== source.repoPath)
            throw new Error('Snapshot root changed');
          const snapshot = await this.integrationScheduler.runExclusive(
            [teamRepositoryMutationKey(source.repoPath), root.mutationKey],
            async () => {
              this.assertPreflightNotCanceled(executionId);
              if (
                (await workspaceMutationBinding(root.sourcePath)).rootIdentityDigest !==
                root.identity
              )
                throw new Error('Snapshot root identity changed');
              return manager.createSnapshot(id, root.sourcePath);
            },
          );
          snapshots.push(id);
          this.assertPreflightNotCanceled(executionId);
          repoPath = snapshot.repoPath;
          head = snapshot.head;
        }
        repositoryRecords.push({
          ...target,
          repoPath,
          baseHead: head,
          workerHead: null,
          integratedHead: null,
          state: 'active',
          changedFiles: [],
        });
      }
      recorded = this.persistence.createTeamExecutionIsolation({
        executionId,
        repositories: repositoryRecords,
        roots: rootRecords,
        now: this.isoNow(),
      });
    } catch (error) {
      for (const id of snapshots) await manager.removeUnusedSnapshot(id);
      throw error;
    }
    this.notifyExecutionIsolationChanged(executionId);
    for (const repository of recorded.repositories)
      await this.ensurePreflightWorktreeCreated(executionId, {
        agentId,
        worktreeId: isolationWorktreeId(executionId, repository.ordinal),
        repoPath: repository.repoPath,
        baseRef: repository.baseHead,
      });
    return this.updateExecutionIsolation({
      executionId: recorded.executionId,
      phase: 'running',
      roots: await bindIsolatedMutationRoots(recorded.roots),
      resumeKind: null,
      reason: null,
      now: this.isoNow(),
    });
  }

  private assertPreflightNotCanceled(executionId: string): void {
    if (this.executionScheduler.isCancellationRequested(executionId))
      throw new Error('Execution canceled during workspace preparation');
  }

  private async ensurePreflightWorktreeCreated(
    executionId: string,
    input: Parameters<WorkerWorktreeManager['ensureCreated']>[0],
  ): Promise<void> {
    this.assertPreflightNotCanceled(executionId);
    await this.worktreeManager!.ensureCreated(input);
    this.assertPreflightNotCanceled(executionId);
  }

  private runtimeWorkspaceForIsolation(
    isolation: TeamExecutionIsolationRecord,
  ): RuntimeWorkspaceSet {
    const primary = isolation.roots.find(({ role }) => role === 'primary');
    if (primary === undefined) throw new Error('Team execution isolation has no Primary root');
    return {
      primaryRootId: primary.rootId,
      roots: isolation.roots.map((root) => ({
        rootId: root.rootId,
        path: root.isolatedPath,
        label: root.rootLabel,
        role: root.role,
      })),
      digest: createHash('sha256')
        .update(
          JSON.stringify(
            isolation.roots.map(({ rootId, isolatedPath, identity, role }) => ({
              rootId,
              isolatedPath,
              identity,
              role,
            })),
          ),
        )
        .digest('hex'),
    };
  }

  private runtimeWorkspaceForTask(taskId: string): RuntimeWorkspaceSet {
    const workspace = this.persistence.getEffectiveWorkspaceSet(taskId);
    const unhealthy = workspace.roots.find(({ status }) => status !== 'available');
    if (unhealthy !== undefined)
      throw new Error(`Team workspace root is not available: ${unhealthy.label}`);
    return {
      primaryRootId: workspace.primaryRootId,
      roots: workspace.roots.map((root) => ({
        rootId: root.rootId,
        path: root.path,
        label: root.label,
        role: root.role,
      })),
      digest: workspace.digest,
    };
  }

  /**
   * The check every workspace-write assignment passes. Reads only (see `requireCleanRepositorySet`),
   * so hiring and offering Team ask exactly this too (issue #1241).
   */
  private async requireWorkspaceWriteEligibility(
    taskId: string,
    options: Readonly<{ timeoutMs?: number }> = {},
  ) {
    if (this.worktreeManager === undefined)
      throw new Error('workspace-write execution requires Worker worktree support');
    await this.verifyWorkspace?.(taskId);
    const workspace = this.persistence.getEffectiveWorkspaceSet(taskId);
    if (workspace.roots.length === 0)
      throw new TeamWorkspaceRepositoryError('workspace_missing', {
        cause: new Error('workspace-write execution requires a workspace'),
      });
    const unhealthy = workspace.roots.find(({ status }) => status !== 'available');
    if (unhealthy !== undefined)
      throw new Error(`workspace-write root is not available: ${unhealthy.label}`);
    const manager = this.worktreeManager;
    const rootPaths = workspace.roots.map(({ path }) => path);
    try {
      return await this.outsideIntegration(rootPaths, () =>
        manager.requireCleanRepositorySet(rootPaths, options),
      ).catch((error: unknown) => {
        // Wait out an overlapping integration before deciding that the user's own draft
        // needs a snapshot. No temporary repository is created until dispatch.
        const problem = workspaceRepositoryProblemOf(error);
        if (
          problem === 'workspace_not_git' ||
          problem === 'workspace_no_commit' ||
          problem === 'workspace_dirty'
        )
          return manager.requireSnapshotRoots(rootPaths, options.timeoutMs);
        throw error;
      });
    } catch (error) {
      const problem = workspaceRepositoryProblemOf(error);
      if (problem === null) throw error;
      throw new TeamWorkspaceRepositoryError(problem, { cause: error });
    }
  }

  /**
   * The Workspace reason a writing Worker was last refused in this Task, if that happened at or
   * after `since` (an ISO time, the Turn's start): a requested Team Turn that ends with no Worker
   * reports this instead of the generic "no Worker was created" (issue #1241).
   */
  workspaceRefusalSince(taskId: string, since: string): TeamWorkspaceRepositoryError | null {
    const refusal = this.workspaceRefusals.get(taskId);
    return refusal !== undefined && refusal.at >= since ? refusal.error : null;
  }

  private hireRevision(taskId: string): number {
    return this.hireRevisions.get(taskId) ?? 0;
  }

  /**
   * Cancels every hire of this Task that has not yet entered the Team's queue: such a hire refuses
   * with `TeamHireRevokedError` instead of creating a Worker or reopening the Team. A hire checks
   * the Workspace outside the queue (issue #1241), so without this a stop that came in meanwhile
   * would run first and the hire after it. Stop all calls it itself; Main calls it when the Leader's
   * Turn is stopped and when the Task is archived.
   *
   * It also refuses, with `TeamWorkStoppedError`, everything else the Leader's tools asked for before
   * the stop and that has not started yet (`requesterGuard`). `stoppedTurnId` is the Leader's Turn
   * being stopped: whatever that reply still asks for afterwards is refused too.
   */
  revokePendingHires(taskId: string, stoppedTurnId: string | null = null): void {
    this.hireRevisions.set(taskId, this.hireRevision(taskId) + 1);
    if (stoppedTurnId !== null) this.stoppedTurns.set(taskId, stoppedTurnId);
  }

  /**
   * Whether a workspace-write assignment would pass right now in this Task's Workspace (issue
   * #1241): assignment needs either clean repository bases or roots safe to snapshot. Hiring a
   * writing Worker and offering Team on a Turn the user did not ask Team for both ask this, so
   * neither leaves the user with a Team whose every assignment fails. Rejects with a
   * `TeamWorkspaceRepositoryError` (a fixed message the Leader can pass on, one per cause) when the
   * cause is known, otherwise with the original error.
   */
  async requireWorkspaceWriteReady(
    taskId: string,
    options: Readonly<{ timeoutMs?: number }> = {},
  ): Promise<void> {
    await this.requireWorkspaceWriteEligibility(taskId, options);
  }

  /**
   * Runs a check that the parent checkout is clean so that an integration into it cannot fail the
   * check (issue #853). An integration cherry-picks into that checkout, and while it runs
   * `git status` shows its changes and a `CHERRY_PICK_HEAD`, so a check beside it could refuse a
   * clean Workspace. The check runs at once, beside the integrations, and only a refusal that an
   * integration on the same repositories overlapped is checked again, between integrations, after
   * the running one alone (issue #864). Anything it still finds dirty is not this app's, and an
   * assignment never waits behind the queue of integrations while it holds the Team's queue.
   * The repositories are resolved only for that second check, so a passing check costs no Git
   * call beyond its own.
   */
  private async outsideIntegration<T>(
    rootPaths: readonly string[],
    check: () => Promise<T>,
  ): Promise<T> {
    const manager = this.worktreeManager;
    if (manager === undefined) throw new Error('Worker worktree support is unavailable');
    return this.integrationScheduler.readBesideIntegrations(async () => {
      // A root that is not in a repository is refused by the check itself, with its own error.
      const repositories = await Promise.all(
        rootPaths.map((path) => manager.resolveRepositoryPath(path).catch(() => null)),
      );
      return repositories
        .filter((path): path is string => path !== null)
        .map(teamRepositoryMutationKey);
    }, check);
  }

  /**
   * The commit a Worker's changes are integrated as. A Mission keeps its `Mission <id> step <n>`
   * subject; a Team execution outside a Mission names the Worker's role and assigned task instead,
   * so neither commit is an empty, identical line (issue #829). The task text is user-written, so it
   * is secret-redacted, flattened to one line, and bounded before it reaches the repository history.
   */
  private workerCommitMessage(input: {
    agentId: string;
    teamTaskId: string;
    missionId: string | null;
    stepOrdinal: number;
    repositoryOrdinal?: number;
  }): string {
    const teamTask = this.persistence.getTeamTask(input.teamTaskId);
    const role = this.persistence
      .getTeamSnapshot(teamTask.teamId)
      .agents.find(({ id }) => id === input.agentId)?.role;
    const assignment = [
      commitMessageLine(role ?? '', 40) || 'Worker',
      commitMessageLine(teamTask.description, 72),
    ]
      .filter((part) => part !== '')
      .join(': ');
    const repository =
      input.repositoryOrdinal === undefined ? '' : ` repository ${input.repositoryOrdinal}`;
    return input.missionId === null
      ? `Sprint Coder Team ${assignment}${repository}`
      : `Sprint Coder Mission ${input.missionId} step ${input.stepOrdinal}${repository}\n\n${assignment}`;
  }

  private async finalizeIsolation(input: {
    isolation: TeamExecutionIsolationRecord;
    agentId: string;
    teamTaskId: string;
    missionId: string | null;
    stepOrdinal: number;
  }): Promise<{ isolation: TeamExecutionIsolationRecord; changedFiles: readonly string[] }> {
    if (this.worktreeManager === undefined)
      throw new Error('Mission worktree manager is unavailable');
    let isolation = input.isolation;
    try {
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'finalizing',
        resumeKind: null,
        reason: null,
        now: this.isoNow(),
      });
      for (const repository of isolation.repositories.filter(({ state }) => state === 'active')) {
        const finalized = await this.worktreeManager.finalizeChanges({
          agentId: input.agentId,
          worktreeId: isolationWorktreeId(isolation.executionId, repository.ordinal),
          repoPath: repository.repoPath,
          baseHead: repository.baseHead,
          commitMessage: this.workerCommitMessage({
            ...input,
            repositoryOrdinal: repository.ordinal,
          }),
        });
        isolation = this.updateExecutionIsolation({
          executionId: isolation.executionId,
          phase: 'finalizing',
          repositories: replaceIsolationRepository(isolation.repositories, repository.ordinal, {
            ...repository,
            workerHead: finalized.workerHead,
            state: 'ready',
            changedFiles: [...finalized.changedFiles],
          }),
          now: this.isoNow(),
        });
      }
      // Main verifies the Worker's Edit Sagas while the isolated worktree still exists. After integration
      // the worktree is removed and the Leader Turn's completion gate skips these Sagas (issue #516), so
      // their verification evidence is recorded here. An unverified Saga does not stop integration. It
      // never becomes evidence, and it is judged at the end as a Leader-written one is: files changed
      // after the edit do not keep the Leader Turn from completing, files Main could not look at do.
      // A verification error is treated the same way: nothing is recorded (the transaction rolls
      // back), so the completion gate still holds, and the Worker's work is integrated regardless.
      // Both outcomes leave a diagnostic, since the worktree cannot be observed after integration.
      try {
        const unverified = this.persistence.verifyTeamExecutionIsolationEditSagaPostImages({
          executionId: isolation.executionId,
          createdAt: this.isoNow(),
        });
        if (unverified.length > 0)
          this.reportIsolationVerification(
            isolation.executionId,
            input,
            'team.isolation.sagas_unverified',
            String(unverified.length),
          );
      } catch (error) {
        this.reportIsolationVerification(
          isolation.executionId,
          input,
          'team.isolation.verification_failed',
          error instanceof Error ? error.name : 'Error',
        );
      }
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'waiting_integration',
        resumeKind: null,
        reason: null,
        now: this.isoNow(),
      });
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'waiting_resume',
        resumeKind: 'integration',
        reason: reason === '' ? 'Repository finalization requires resume' : reason,
        now: this.isoNow(),
      });
      throw new TeamIntegrationResumeRequiredError(isolation.reason ?? 'Finalization failed');
    }
    return {
      isolation,
      changedFiles: this.isolationChangedFiles(isolation),
    };
  }

  /**
   * Records an isolation change and tells the Team screen (issue #635). The Repository row shows the
   * isolation phase, and the screen only refreshes on a Team update, so a Worker that starts waiting
   * for another Worker's integration or begins integrating stayed on its old phase until the screen
   * was reopened. Nothing in this coordinator wraps these writes in a persistence transaction, so
   * each one is committed before the notice goes out.
   */
  private updateExecutionIsolation(
    input: Parameters<PersistenceClient['updateTeamExecutionIsolation']>[0],
  ): TeamExecutionIsolationRecord {
    const updated = this.persistence.updateTeamExecutionIsolation(input);
    this.notifyExecutionIsolationChanged(input.executionId);
    return updated;
  }

  private notifyExecutionIsolationChanged(executionId: string): void {
    try {
      const execution = this.persistence.getTeamExecution(executionId);
      this.emit(this.persistence.getTeam(execution.teamId).taskId, execution.teamId);
    } catch {
      // A screen notice is best effort and must not change the isolation write or its caller.
    }
  }

  private reportIsolationVerification(
    executionId: string,
    input: Readonly<{ agentId: string; missionId: string | null }>,
    event: 'team.isolation.sagas_unverified' | 'team.isolation.verification_failed',
    result: string,
  ): void {
    try {
      const execution = this.persistence.getTeamExecution(executionId);
      this.diagnostic?.({
        event,
        taskId: this.persistence.getTeam(execution.teamId).taskId,
        teamId: execution.teamId,
        missionId: input.missionId ?? '',
        workerId: input.agentId,
        status: 'unverified',
        result,
      });
    } catch {
      // Diagnostics are best effort and must not affect integration.
    }
  }

  private async integrateIsolation(
    initial: TeamExecutionIsolationRecord,
  ): Promise<TeamExecutionIsolationRecord> {
    if (this.worktreeManager === undefined)
      throw new Error('Mission worktree manager is unavailable');
    let isolation = initial;
    let integratingOrdinal: number | null = null;
    try {
      this.persistence.acquireTeamIntegrationRootLeases({
        executionId: isolation.executionId,
        roots: isolationLeaseBindings(isolation),
        now: this.isoNow(),
      });
      await this.assertGraphIntegrationScope(isolation.executionId, isolation.repositories);
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'integrating',
        resumeKind: null,
        reason: null,
        now: this.isoNow(),
      });
      const primaryRepositoryOrdinal = isolation.roots.find(
        ({ role }) => role === 'primary',
      )?.repositoryOrdinal;
      const integrationOrder = [...isolation.repositories].sort((left, right) => {
        if (left.ordinal === primaryRepositoryOrdinal) return 1;
        if (right.ordinal === primaryRepositoryOrdinal) return -1;
        return left.ordinal - right.ordinal;
      });
      for (const repository of integrationOrder.filter(({ state }) =>
        ['ready', 'integrated'].includes(state),
      )) {
        integratingOrdinal = repository.ordinal;
        if (repository.workerHead === null)
          throw new Error('All repositories must be finalized before integration');
        if (repository.state === 'integrated' && repository.integratedHead === null)
          throw new Error('Integrated repository is missing its sealed HEAD');
        const sealedIntegratedHead = repository.integratedHead;
        const snapshot = this.snapshotRoot(isolation, repository);
        const integrated = snapshot
          ? await this.worktreeManager.integrateSnapshot(
              { ...repository, workerHead: repository.workerHead },
              snapshot,
              repository.state === 'integrated',
            )
          : repository.state === 'integrated'
            ? await this.worktreeManager.revalidateIntegration({
                repoPath: repository.repoPath,
                baseHead: repository.baseHead,
                workerHead: repository.workerHead,
                integratedHead: sealedIntegratedHead as string,
              })
            : await this.worktreeManager.integrate({
                repoPath: repository.repoPath,
                baseHead: repository.baseHead,
                workerHead: repository.workerHead,
              });
        isolation = this.updateExecutionIsolation({
          executionId: isolation.executionId,
          phase: 'integrating',
          repositories: replaceIsolationRepository(isolation.repositories, repository.ordinal, {
            ...repository,
            integratedHead:
              repository.state === 'integrated'
                ? repository.integratedHead
                : integrated.integratedHead,
            state: 'integrated',
          }),
          now: this.isoNow(),
        });
      }
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'completed',
        resumeKind: null,
        reason: null,
        now: this.isoNow(),
      });
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      const conflicted =
        error instanceof WorktreeIntegrationConflictError && integratingOrdinal !== null
          ? this.labelIsolationPaths(isolation, integratingOrdinal, error.conflictedFiles)
          : [];
      const integratedRepositories =
        error instanceof WorktreeIntegrationConflictError && integratingOrdinal !== null
          ? this.integratedRepositoryLabels(isolation, integratingOrdinal)
          : [];
      isolation = this.updateExecutionIsolation({
        executionId: isolation.executionId,
        phase: 'waiting_resume',
        resumeKind: 'integration',
        reason: reason === '' ? 'Repository integration requires resume' : reason,
        now: this.isoNow(),
      });
      throw new TeamIntegrationResumeRequiredError(
        isolation.reason ?? 'Integration failed',
        conflicted,
        integratedRepositories,
      );
    } finally {
      this.persistence.releaseTeamIntegrationRootLeases(isolation.executionId);
    }
    return isolation;
  }

  private async queueIsolationIntegration(
    isolation: TeamExecutionIsolationRecord,
  ): Promise<TeamExecutionIsolationRecord> {
    let integrated: TeamExecutionIsolationRecord | null = null;
    await this.integrationScheduler.submit({
      executionId: isolation.executionId,
      mutationKeys: isolationLeaseBindings(isolation).map(({ mutationKey }) => mutationKey),
      run: async () => {
        const current = this.persistence.getTeamExecutionIsolation(isolation.executionId);
        if (current === null) throw new Error('Queued Team isolation no longer exists');
        integrated = await this.integrateIsolation(current);
      },
    });
    if (integrated === null) throw new Error('Integration scheduler completed without a result');
    return integrated;
  }

  private async queueMissionWorktreeIntegration(
    initial: TeamMissionWorktreeRecord,
  ): Promise<TeamMissionWorktreeRecord> {
    if (!this.worktreeManager) throw new Error('Mission worktree manager is unavailable');
    const manager = this.worktreeManager;
    const repository = await manager.resolveRepositoryPath(initial.repoPath);
    const root = await workspaceMutationBinding(initial.repoPath);
    const roots = [
      {
        rootId: 'legacy-primary',
        mutationKey: root.workspaceKey,
        identity: root.rootIdentityDigest,
      },
      repositoryLeaseBinding(repository, 1),
    ];
    let integrated: TeamMissionWorktreeRecord | null = null;
    await this.integrationScheduler.submit({
      executionId: initial.executionId,
      mutationKeys: roots.map((root) => root.mutationKey),
      run: async () => {
        const current = this.persistence.getTeamMissionWorktree(initial.executionId);
        if (
          !current ||
          current.state !== 'ready' ||
          current.workerHead === null ||
          current.workerHead !== initial.workerHead ||
          current.baseHead !== initial.baseHead ||
          current.agentId !== initial.agentId ||
          current.repoPath !== initial.repoPath
        )
          throw new Error('Queued Mission integration changed');
        const freshRoot = await workspaceMutationBinding(current.repoPath);
        if (
          freshRoot.rootIdentityDigest !== root.rootIdentityDigest ||
          (await manager.resolveRepositoryPath(current.repoPath)) !== repository
        )
          throw new Error('Queued Mission repository identity changed');
        this.persistence.acquireTeamIntegrationRootLeases({
          executionId: current.executionId,
          roots,
          now: this.isoNow(),
        });
        try {
          await this.assertGraphIntegrationScope(current.executionId, [
            { repoPath: repository, baseHead: current.baseHead, workerHead: current.workerHead },
          ]);
          const result = await manager.integrate({
            repoPath: repository,
            baseHead: current.baseHead,
            workerHead: current.workerHead,
          });
          integrated = this.persistence.updateTeamMissionWorktree({
            executionId: current.executionId,
            to: 'integrated',
            integratedHead: result.integratedHead,
            reason: null,
            now: this.isoNow(),
          });
        } finally {
          this.persistence.releaseTeamIntegrationRootLeases(current.executionId);
        }
      },
    });
    if (integrated === null) throw new Error('Mission integration completed without a result');
    return integrated;
  }

  /**
   * Holds `workExecutionId`'s sealed changes unless they are all within the agreed write scope of the
   * Graph step that owns the work (`graphScopeExecutionId`), whose resource ownership and consent
   * must still be current. A Manager's Worker is held once that step has ended, since no running
   * step's agreement covers its writes any more.
   */
  private async assertGraphIntegrationScope(
    workExecutionId: string,
    repositories: readonly { repoPath: string; baseHead: string; workerHead: string | null }[],
  ): Promise<void> {
    const executionId = this.graphScopeExecutionId(workExecutionId);
    if (executionId === null) return;
    if (!this.worktreeManager) throw new Error('Graph worktree manager is unavailable');
    const readOwner = () => {
      const mission = this.persistence.getTeamMissionForExecution(executionId);
      if (!mission || mission.mode !== 'graph' || mission.state !== 'running')
        throw new Error('Graph integration is not active');
      const graph = this.persistence.getGraphTeamMission(mission.id);
      const step = graph?.steps.find((step) => step.executionId === executionId);
      const owner = this.persistence
        .listGraphResourceReservations(mission.id)
        .find((row) => row.executionId === executionId && row.state === 'active');
      if (
        !graph ||
        !step ||
        !owner ||
        owner.generation !== step.generation ||
        owner.attemptId === null ||
        owner.attemptId !== this.persistence.listTeamAttempts(executionId).at(-1)?.id ||
        graph.policyEpoch !== this.persistence.getPermissionPolicy(graph.taskId).policyEpoch ||
        graph.workspaceDigest !== this.persistence.getEffectiveWorkspaceSet(graph.taskId).digest
      )
        throw new Error('Graph integration ownership or authority changed');
      if (!this.persistence.getGraphStepAgreement)
        throw new Error('Graph owner consent lookup is unavailable');
      const authorized = this.persistence.getGraphStepAgreement(
        mission.id,
        step.key,
        step.generation,
        owner.id,
      );
      return { graph: authorized, step, owner };
    };
    const initial = readOwner();
    // Check every repository before the first parent checkout can be changed.
    for (const repository of repositories) {
      if (repository.workerHead === null) throw new Error('Graph Worker commit is not sealed');
      const changes = await this.worktreeManager.readSealedChanges({
        ...repository,
        workerHead: repository.workerHead,
      });
      const isolation = this.persistence.getTeamExecutionIsolation(workExecutionId);
      const record = isolation?.repositories.find(
        ({ repoPath }) => repoPath === repository.repoPath,
      );
      const snapshot = isolation && record ? this.snapshotRoot(isolation, record) : null;
      await assertGraphWriteCoverage(
        initial.graph,
        initial.step.key,
        initial.owner.writeFootprints,
        snapshot?.sourcePath ?? repository.repoPath,
        changes,
      );
    }
    const current = readOwner();
    if (
      current.owner.id !== initial.owner.id ||
      current.owner.attemptId !== initial.owner.attemptId ||
      current.step.generation !== initial.step.generation ||
      current.graph.semanticDigest !== initial.graph.semanticDigest ||
      current.graph.contextDigest !== initial.graph.contextDigest ||
      current.graph.consentId !== initial.graph.consentId
    )
      throw new Error('Graph integration changed during validation');
  }

  private async revalidateIntegratedIsolation(
    initial: TeamExecutionIsolationRecord,
  ): Promise<TeamExecutionIsolationRecord> {
    if (this.worktreeManager === undefined)
      throw new Error('Mission worktree manager is unavailable');
    try {
      for (const repository of initial.repositories) {
        if (repository.workerHead === null || repository.integratedHead === null)
          throw new Error('Completed isolation repository is missing its sealed Git heads');
        const snapshot = this.snapshotRoot(initial, repository);
        const verified = snapshot
          ? await this.worktreeManager.integrateSnapshot(
              { ...repository, workerHead: repository.workerHead },
              snapshot,
              true,
            )
          : await this.worktreeManager.revalidateIntegration({
              repoPath: repository.repoPath,
              baseHead: repository.baseHead,
              workerHead: repository.workerHead,
              integratedHead: repository.integratedHead,
            });
        if (verified.integratedHead !== repository.integratedHead)
          throw new Error(`Integrated repository HEAD changed: ${repository.repoPath}`);
      }
      return initial;
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      const waiting = this.updateExecutionIsolation({
        executionId: initial.executionId,
        phase: 'waiting_resume',
        resumeKind: 'integration',
        reason: reason === '' ? 'Integrated repository requires revalidation' : reason,
        now: this.isoNow(),
      });
      throw new TeamIntegrationResumeRequiredError(
        waiting.reason ?? 'Integrated repository changed before resume',
      );
    }
  }

  private snapshotRoot(
    isolation: TeamExecutionIsolationRecord,
    repository: TeamExecutionIsolation['repositories'][number],
  ) {
    const id = isolationWorktreeId(isolation.executionId, repository.ordinal);
    if (repository.repoPath !== this.worktreeManager?.snapshotPathFor(id)) return null;
    const root = isolation.roots.find(
      ({ repositoryOrdinal }) => repositoryOrdinal === repository.ordinal,
    );
    if (!root) throw new Error('Missing snapshot workspace root');
    return root;
  }

  private isolationChangedFiles(isolation: TeamExecutionIsolationRecord): readonly string[] {
    return isolation.repositories.flatMap(({ ordinal, changedFiles }) =>
      this.labelIsolationPaths(isolation, ordinal, changedFiles),
    );
  }

  /** Repository-relative paths of one isolation repository, named by the Workspace root they are in. */
  /** Root labels of the repositories other than `exceptOrdinal` already integrated into the Workspace. */
  private integratedRepositoryLabels(
    isolation: TeamExecutionIsolationRecord,
    exceptOrdinal: number,
  ): readonly string[] {
    return isolation.repositories
      .filter(({ ordinal, state }) => ordinal !== exceptOrdinal && state === 'integrated')
      .map(({ ordinal }) => {
        const labels = isolation.roots
          .filter(({ repositoryOrdinal }) => repositoryOrdinal === ordinal)
          .map(({ rootLabel }) => rootLabel);
        return labels.length > 0 ? labels.join(' / ') : `repository-${ordinal}`;
      });
  }

  private labelIsolationPaths(
    isolation: TeamExecutionIsolationRecord,
    ordinal: number,
    paths: readonly string[],
  ): readonly string[] {
    const repository = isolation.repositories.find((candidate) => candidate.ordinal === ordinal);
    if (repository === undefined) return paths.map((path) => `repository-${ordinal} › ${path}`);
    const roots = isolation.roots.filter(({ repositoryOrdinal }) => repositoryOrdinal === ordinal);
    const snapshot = this.snapshotRoot(isolation, repository);
    if (snapshot) return paths.map((path) => `${snapshot.rootLabel} › ${path}`);
    return paths.map((path) => {
      const root = roots.find((candidate) => {
        const prefix = relative(repository.repoPath, candidate.sourcePath).split(sep).join('/');
        return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
      });
      if (root === undefined) return `repository-${ordinal} › ${path}`;
      const prefix = relative(repository.repoPath, root.sourcePath).split(sep).join('/');
      const rootedPath = prefix === '' ? path : path.slice(prefix.length + 1);
      return `${root.rootLabel} › ${rootedPath}`;
    });
  }

  /**
   * Removes each worktree of an isolation after its changes were integrated (or, from a canceled
   * preflight, after it was quarantined). Every repository is tried, and one whose worktree stays on
   * disk does not stop the others (issue #569): Windows refuses to delete a file another process
   * holds open (Explorer, a terminal, an editor, antivirus), and a worktree changed after
   * integration is never removed. Once all were tried, the isolation and only the repositories left
   * are quarantined in one write, since a completed isolation must have every repository integrated
   * or cleaned. Each keeps its integrated HEAD, so the Team screen shows its change as integrated and
   * lists the worktree to inspect or discard (issue #544), and the reason says so in Japanese.
   *
   * Nothing is thrown: the Worker's result and the integration are already recorded, and callers
   * go on to report them. Returns whether every outcome was recorded. False means a write to the
   * isolation failed, so it may still say completed with a repository integrated whose worktree was
   * removed or kept. The caller then keeps the execution's saved completion, as a crash before the
   * cleanup would, so the startup recovery tries the cleanup again and records it. A Graph Mission
   * step saves no completion, so nothing retries its cleanup after either.
   */
  private async cleanupIntegratedExecutionIsolation(
    isolation: TeamExecutionIsolationRecord,
    agentId: string,
  ): Promise<boolean> {
    const worktreeManager = this.worktreeManager;
    if (worktreeManager === undefined) return true;
    let recorded = true;
    const kept = new Map<number, string>();
    for (const repository of isolation.repositories) {
      if (repository.state === 'cleaned') continue;
      try {
        const { outcome } = await worktreeManager.cleanup({
          agentId,
          worktreeId: isolationWorktreeId(isolation.executionId, repository.ordinal),
          repoPath: repository.repoPath,
        });
        if (outcome !== 'removed') {
          kept.set(repository.ordinal, INTEGRATED_WORKTREE_KEPT);
          continue;
        }
      } catch (error) {
        kept.set(repository.ordinal, integratedWorktreeCleanupError(error));
        continue;
      }
      try {
        // Re-read after the Git await, so a concurrent update to this isolation is not reverted.
        const latest = this.persistence.getTeamExecutionIsolation(isolation.executionId);
        const latestRepository = latest?.repositories.find(
          ({ ordinal }) => ordinal === repository.ordinal,
        );
        if (
          latest !== null &&
          latestRepository !== undefined &&
          latestRepository.state !== 'cleaned'
        )
          this.updateExecutionIsolation({
            executionId: latest.executionId,
            phase: latest.phase,
            repositories: replaceIsolationRepository(latest.repositories, repository.ordinal, {
              ...latestRepository,
              state: 'cleaned',
            }),
            now: this.isoNow(),
          });
      } catch {
        recorded = false;
      }
    }
    if (kept.size === 0) return recorded;
    try {
      const latest = this.persistence.getTeamExecutionIsolation(isolation.executionId);
      if (latest === null) return recorded;
      const left = latest.repositories.filter(
        ({ ordinal, state }) => kept.has(ordinal) && state !== 'cleaned',
      );
      if (left.length === 0) return recorded;
      // A canceled preflight never integrated, so its own quarantine reason stays.
      const integrated = left.find(({ integratedHead }) => integratedHead !== null);
      this.updateExecutionIsolation({
        executionId: latest.executionId,
        phase: 'quarantined',
        repositories: latest.repositories.map((repository) =>
          left.includes(repository) ? { ...repository, state: 'quarantined' } : repository,
        ),
        resumeKind: null,
        reason:
          integrated === undefined
            ? latest.reason
            : integratedWorktreeCleanupReason(kept.get(integrated.ordinal)!),
        now: this.isoNow(),
      });
    } catch {
      return false;
    }
    return recorded;
  }

  private async recoverIntegratedWorktreeCleanup(): Promise<void> {
    if (this.worktreeManager === undefined) return;
    for (const isolation of this.persistence.listTeamExecutionIsolations()) {
      if (
        isolation.phase !== 'completed' ||
        !isolation.repositories.some(({ state }) => state === 'integrated')
      )
        continue;
      const completion = this.persistence.getTeamExecutionIsolationCompletion(
        isolation.executionId,
      );
      if (completion === null) continue;
      try {
        for (const repository of isolation.repositories) {
          if (repository.state === 'cleaned') continue;
          const worktreeId = isolationWorktreeId(isolation.executionId, repository.ordinal);
          if (!this.worktreeManager.ownsWorktreePath(worktreeId, repository.worktreePath))
            throw new Error('Recorded worktree path is not owned by Sprint Coder');
        }
        const verified = await this.revalidateIntegratedIsolation(isolation);
        // An outcome that could not be recorded keeps the completion, so the next launch retries.
        if (!(await this.cleanupIntegratedExecutionIsolation(verified, completion.agentId)))
          continue;
        const current = this.persistence.getTeamExecutionIsolation(isolation.executionId);
        if (current?.repositories.every(({ state }) => state === 'cleaned')) {
          this.persistence.deleteTeamExecutionIsolationCompletion(isolation.executionId);
        } else if (current !== null) {
          this.quarantineExecutionIsolation(
            isolation.executionId,
            new Error('Integrated worktree could not be safely reclaimed'),
          );
        }
      } catch (error) {
        this.quarantineExecutionIsolation(isolation.executionId, error);
      }
    }
  }

  private async reclaimTerminalExecutionIsolation(
    executionId: string,
    agentId: string,
    runtimeStopConfirmed: boolean,
  ): Promise<boolean> {
    const worktreeManager = this.worktreeManager;
    if (worktreeManager === undefined || !runtimeStopConfirmed) return false;
    try {
      const execution = this.persistence.getTeamExecution(executionId);
      if (execution.state !== 'failed' && execution.state !== 'canceled') return false;
      if (this.persistence.getTeamMissionForExecution(executionId)?.mode === 'graph') return false;
      const isolation = this.persistence.getTeamExecutionIsolation(executionId);
      if (
        isolation === null ||
        isolation.phase !== 'quarantined' ||
        isolation.resumeKind !== null ||
        this.persistence.getTeamExecutionIsolationCompletion(executionId) !== null
      )
        return false;
      this.persistence.setTeamExecutionIsolationReclaimConfirmedAt(executionId, this.isoNow());
      let current = isolation;
      let reclaimed = false;
      // A repository kept only because removal failed (a lock, an error) is retried on the next
      // launch. One kept because it changed never qualifies, so it does not keep the record.
      let retryLater = false;
      for (const repository of current.repositories) {
        if (repository.state !== 'quarantined') continue;
        const worktreeId = isolationWorktreeId(executionId, repository.ordinal);
        if (!worktreeManager.ownsWorktreePath(worktreeId, repository.worktreePath)) continue;
        // Each repository waits on Git, so confirm the isolation is still terminal before touching it.
        const before = this.persistence.getTeamExecutionIsolation(executionId);
        if (before === null || before.phase !== 'quarantined' || before.resumeKind !== null)
          return reclaimed;
        try {
          const result = await worktreeManager.cleanupUnchanged({
            agentId,
            worktreeId,
            repoPath: repository.repoPath,
            baseHead: repository.baseHead,
          });
          if (result.outcome !== 'removed') {
            if (result.changed !== true) {
              retryLater = true;
              this.reportReclaimKept(
                executionId,
                agentId,
                repository.ordinal,
                result.reason ?? 'unknown',
              );
            }
            continue;
          }
          // Re-read after the Git await, so a concurrent update to this isolation is neither
          // reverted nor overridden with a stale phase.
          const latest = this.persistence.getTeamExecutionIsolation(executionId);
          if (latest === null || latest.phase !== 'quarantined' || latest.resumeKind !== null)
            return reclaimed;
          const latestRepository =
            latest.repositories.find(({ ordinal }) => ordinal === repository.ordinal) ?? repository;
          current = this.updateExecutionIsolation({
            executionId,
            phase: 'quarantined',
            repositories: replaceIsolationRepository(latest.repositories, repository.ordinal, {
              ...latestRepository,
              state: 'cleaned',
            }),
            now: this.isoNow(),
          });
          reclaimed = true;
        } catch (error) {
          // One repository must not hide the original Worker failure or skip the others.
          retryLater = true;
          this.reportReclaimKept(
            executionId,
            agentId,
            repository.ordinal,
            error instanceof Error ? error.name : 'Error',
          );
        }
      }
      const settled = this.persistence.getTeamExecutionIsolation(executionId) ?? current;
      if (!retryLater || settled.repositories.every(({ state }) => state === 'cleaned'))
        this.persistence.setTeamExecutionIsolationReclaimConfirmedAt(executionId, null);
      return reclaimed;
    } catch {
      return false;
    }
  }

  /**
   * Records, once per process, that a repository's worktree could not be reclaimed and stays
   * queued for a later attempt (issue #588). The isolation's own quarantine reason (the original
   * Worker failure) is never touched here: this only adds a diagnostic, so a Git lock or a busy
   * directory that outlives the reclaim does not go unrecorded while the app keeps silently
   * retrying it. `reason` is a short classification (`cleanupUnchanged`'s own reason, or a thrown
   * error's `name`) that never carries a worktree path or other detail. The same isolation,
   * repository and reason report only once per process; a fresh launch (a new Set) may report it
   * again, and a repository kept because it changed never reaches this method.
   *
   * The key is marked reported only after the lookups and `this.diagnostic` itself return without
   * throwing (including when `this.diagnostic` is undefined, which is not an error: the call below
   * is then a no-op that cannot throw). A failed attempt — a `getTeamExecution`/`getTeam` miss, or
   * the sink itself throwing — must not be the last word for that reason: the key stays unmarked,
   * so a later retry with the same isolation, repository and reason tries again instead of being
   * silently dropped forever by a transient failure here.
   */
  private reportReclaimKept(
    executionId: string,
    agentId: string,
    repositoryOrdinal: number,
    reason: string,
  ): void {
    const key = `${executionId}:${repositoryOrdinal}:${reason}`;
    if (this.reclaimKeptReasonsReported.has(key)) return;
    try {
      const execution = this.persistence.getTeamExecution(executionId);
      this.diagnostic?.({
        event: 'team.isolation.reclaim_kept',
        taskId: this.persistence.getTeam(execution.teamId).taskId,
        teamId: execution.teamId,
        workerId: agentId,
        status: 'retry',
        result: reason,
      });
      this.reclaimKeptReasonsReported.add(key);
    } catch {
      // Diagnostics are best effort and must not affect the reclaim.
    }
  }

  private async recoverTerminalWorktreeReclaim(): Promise<void> {
    if (this.worktreeManager === undefined) return;
    let confirmed: readonly TeamExecutionIsolationRecord[];
    try {
      confirmed = this.persistence.listReclaimConfirmedTeamExecutionIsolations();
    } catch {
      return;
    }
    for (const isolation of confirmed) {
      try {
        await this.reclaimTerminalExecutionIsolation(
          isolation.executionId,
          this.persistence.getTeamExecution(isolation.executionId).assigneeAgentId,
          true,
        );
      } catch {
        // Startup reclaim is best-effort. A confirmed isolation is retried on the next launch.
      }
    }
  }

  /**
   * Cancels an execution that is not running: queued, waiting to resume, or not yet admitted. A
   * write execution's isolation is quarantined too (issue #589), except while the Scheduler holds
   * the execution in preflight, which quarantines and cleans it up once it sees the cancellation.
   *
   * An unchanged worktree is then reclaimed (issue #537) only when the Worker's runtime call is known
   * to have returned: its result is saved only after that, and no Turn of the execution starts while
   * the result is kept. Any other waiting execution may be left by an app restart or by a stop Main
   * could not confirm, so its worktree stays for the user to inspect or discard (issue #544).
   */
  private async cancelWaitingExecution(
    execution: TeamExecutionRecord,
  ): Promise<TeamExecutionRecord> {
    const canceled = this.persistence.cancelQueuedTeamExecution(execution.id, this.isoNow());
    await this.retireCanceledIsolation(canceled);
    return canceled;
  }

  /** 取り消した直後に、同期に呼ぶ。担当の結果がまだ残っているうちに、作業場所の扱いを決める。 */
  private async retireCanceledIsolation(execution: TeamExecutionRecord): Promise<void> {
    const workerReturned =
      this.persistence.getTeamExecutionIsolationCompletion(execution.id) !== null &&
      this.runtime.hasUnsettledTurn?.(execution.assigneeAgentId, execution.id) !== true;
    if (
      !this.executionScheduler.isCancellationRequested(execution.id) &&
      this.quarantineCanceledExecutionIsolation(execution.id) &&
      workerReturned
    )
      await this.reclaimTerminalExecutionIsolation(execution.id, execution.assigneeAgentId, true);
  }

  /**
   * Quarantines the isolation of a write execution the user canceled (issue #589), so the Team
   * screen lists its worktrees (issue #544) and a Leader Turn classifies its Edit Sagas by this
   * record (issue #568) rather than as Workspace writes. Every repository keeps its Worker and
   * integrated HEADs, so nothing it changed is lost. An isolation that already ended, `quarantined`
   * or `completed`, keeps its record. A saved Worker result goes: a canceled execution never
   * integrates it, and the reclaim skips an isolation that still has one. Returns whether the
   * isolation was quarantined here.
   */
  private quarantineCanceledExecutionIsolation(executionId: string): boolean {
    const isolation = this.persistence.getTeamExecutionIsolation(executionId);
    if (isolation === null || isolation.phase === 'quarantined' || isolation.phase === 'completed')
      return false;
    this.quarantineExecutionIsolation(executionId, USER_CANCELED_ISOLATION_REASON);
    this.persistence.deleteTeamExecutionIsolationCompletion(executionId);
    return true;
  }

  private quarantineExecutionIsolation(executionId: string, error: unknown): void {
    const current = this.persistence.getTeamExecutionIsolation(executionId);
    if (current === null || current.phase === 'quarantined') return;
    this.persistence.releaseTeamIntegrationRootLeases(executionId);
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
    this.updateExecutionIsolation({
      executionId,
      phase: 'quarantined',
      repositories: current.repositories.map((repository) => ({
        ...repository,
        state: repository.state === 'cleaned' ? 'cleaned' : 'quarantined',
      })),
      resumeKind: null,
      reason: reason === '' ? 'Team execution isolation requires inspection' : reason,
      now: this.isoNow(),
    });
  }

  private async cleanupIntegratedMissionWorktree(
    worktree: TeamMissionWorktreeRecord,
    agentId: string,
  ): Promise<void> {
    if (this.worktreeManager === undefined) return;
    try {
      const result = await this.worktreeManager.cleanup({
        agentId,
        worktreeId: worktree.executionId,
        repoPath: worktree.repoPath,
      });
      this.persistence.updateTeamMissionWorktree({
        executionId: worktree.executionId,
        to: result.outcome === 'removed' ? 'cleaned' : 'quarantined',
        reason:
          result.outcome === 'removed' ? null : 'Integrated worktree remained dirty during cleanup',
        now: this.isoNow(),
      });
    } catch (error) {
      this.quarantineMissionWorktree(worktree.executionId, error);
    }
  }

  private quarantineMissionWorktree(executionId: string, error: unknown): void {
    const current = this.persistence.getTeamMissionWorktree(executionId);
    if (current === null || current.state === 'cleaned') return;
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
    this.persistence.updateTeamMissionWorktree({
      executionId,
      to: 'quarantined',
      reason: reason === '' ? 'Mission worktree requires inspection' : reason,
      now: this.isoNow(),
    });
  }

  private missionWorktreeSummary(executionId: string) {
    const worktree = this.persistence.getTeamMissionWorktree(executionId);
    if (worktree === null) return null;
    return {
      path: worktree.path,
      baseHead: worktree.baseHead,
      state: worktree.state,
      workerHead: worktree.workerHead,
      integratedHead: worktree.integratedHead,
      changedFiles: [...worktree.changedFiles],
      reason: worktree.reason,
    };
  }

  private executionIsolationSummary(executionId: string): TeamExecutionIsolation | null {
    const isolation = this.persistence.getTeamExecutionIsolation(executionId);
    if (isolation === null) return null;
    return {
      phase: isolation.phase,
      resumeKind: isolation.resumeKind,
      repositories: isolation.repositories.map((repository) => ({
        ...repository,
        changedFiles: [...repository.changedFiles],
      })),
      roots: isolation.roots.map((root) => ({ ...root })),
      reason: isolation.reason,
    };
  }

  private captureMissionCheckpoint(
    taskId: string,
    summary: string,
    changedFiles: readonly string[],
  ): TeamMissionCheckpoint {
    const fingerprint = this.captureWorkspaceFingerprint(taskId);
    let workspaceDigest = fingerprint.workspaceDigest;
    if (workspaceDigest === null)
      workspaceDigest = createHash('sha256')
        .update(JSON.stringify({ changedFiles: [...changedFiles].sort(), summary }))
        .digest('hex');
    return {
      summary: summary.slice(0, 4_000),
      changedFiles: [...new Set(changedFiles)].slice(0, 500),
      gitHead: fingerprint.gitHead,
      workspaceDigest,
      recordedAt: this.isoNow(),
    };
  }

  private workspaceFingerprintMatches(taskId: string, checkpoint: TeamMissionCheckpoint): boolean {
    const current = this.captureWorkspaceFingerprint(taskId);
    return (
      current.gitHead === checkpoint.gitHead &&
      current.workspaceDigest === checkpoint.workspaceDigest
    );
  }

  private captureWorkspaceFingerprint(taskId: string): {
    gitHead: string | null;
    workspaceDigest: string | null;
  } {
    return captureGitWorkspaceFingerprint(this.persistence.getWorkspace(taskId));
  }

  private activitySummary(
    snapshot: TeamSnapshot,
    activity: TeamV2ActivityRecord,
  ): TeamActivitySummary {
    const payload =
      typeof activity.payload === 'object' && activity.payload !== null
        ? (activity.payload as Record<string, unknown>)
        : {};
    const statusCandidate =
      typeof payload['to'] === 'string'
        ? payload['to']
        : typeof payload['state'] === 'string'
          ? payload['state']
          : null;
    const queueReasonCandidate =
      typeof payload['queueReason'] === 'string' ? payload['queueReason'] : null;
    const queueReasons = new Set([
      'global_concurrency',
      'connection_concurrency',
      'verification',
      'rate_limit',
      'budget',
      'recovery',
      'automatic_retry',
    ]);
    const actor = snapshot.agents.find(({ id }) => id === activity.actorAgentId);
    const subject = snapshot.agents.find(({ id }) => id === activity.subjectAgentId);
    const selection =
      typeof payload['modelSelection'] === 'object' && payload['modelSelection'] !== null
        ? (payload['modelSelection'] as Record<string, unknown>)
        : {};
    return teamActivitySummarySchema.parse({
      id: activity.id,
      teamId: activity.teamId,
      seq: activity.seq,
      type: activity.type,
      actorAgentId: activity.actorAgentId,
      actorRole: actor?.role ?? null,
      subjectAgentId: activity.subjectAgentId,
      subjectRole: subject?.role ?? null,
      executionId: activity.executionId,
      attemptId: activity.attemptId,
      status: statusCandidate !== null && statusCandidate.length <= 64 ? statusCandidate : null,
      queueReason: queueReasons.has(queueReasonCandidate ?? '') ? queueReasonCandidate : null,
      attemptOrdinal:
        typeof payload['ordinal'] === 'number' &&
        Number.isSafeInteger(payload['ordinal']) &&
        payload['ordinal'] >= 1
          ? payload['ordinal']
          : null,
      terminalReason:
        typeof payload['terminalReason'] === 'string' &&
        payload['terminalReason'].length >= 1 &&
        payload['terminalReason'].length <= 128
          ? payload['terminalReason']
          : null,
      connectionId:
        typeof selection['connectionId'] === 'string' ? selection['connectionId'] : null,
      requestedProvider:
        typeof selection['requestedProvider'] === 'string' ? selection['requestedProvider'] : null,
      requestedModel:
        typeof selection['requestedModel'] === 'string' ? selection['requestedModel'] : null,
      modelSelectionReason:
        typeof payload['modelSelectionReason'] === 'string'
          ? payload['modelSelectionReason']
          : null,
      recordedAt: activity.recordedAt,
    });
  }

  private workerActivityLog(agentId: string): WorkerActivityEntry[] {
    let log = this.workerActivityLogs.get(agentId);
    if (log === undefined) {
      log = this.persistence.listRecentWorkerActivity(agentId, WORKER_ACTIVITY_LOG_LIMIT);
      this.workerActivityLogs.set(agentId, log);
    }
    return log;
  }

  private workerSummary(agent: AgentRecord): WorkerSummary {
    // Only the cursor's label and color reach the Renderer, only while the cursors are on, and only
    // for a Worker still at work: a finished Worker's color may go to the next Worker marked.
    const ended = agent.kind === 'worker' && DESKTOP_MARK_ENDED_STATES.has(agent.state);
    const desktop =
      agent.kind === 'worker' && !ended ? desktopControlWorker(agent.taskId, agent.id) : undefined;
    // Where the mark stops being shown, its cursor is taken down too, so a cursor of the freed
    // color is never drawn twice. Once per end, and best effort: it never throws nor waits here.
    if (ended) void retireDesktopControlWorkerCursor(agent.taskId, agent.id);
    const quietSinceMs = this.quietSinceMs(agent);
    return workerSummarySchema.parse({
      id: agent.id,
      teamId: agent.teamId,
      threadId: agent.threadId,
      taskId: agent.taskId,
      kind: agent.kind,
      role: agent.role,
      state: agent.state,
      objective: agent.objective === null ? null : objectiveWithoutHandover(agent.objective),
      writeCapable: agent.writeCapable,
      currentActivity: agent.currentActivity,
      engine: agent.runtimeKind,
      connectionId: agent.modelSelection.connectionId,
      requestedProvider: agent.modelSelection.requestedProvider,
      requestedModel: agent.modelSelection.requestedModel,
      parentAgentId: agent.parentAgentId,
      depth: agent.depth,
      canDelegate: agent.canDelegate,
      managerPolicy: agent.managerPolicy,
      liveOutput: this.transientWorkerActivity.get(agent.id)?.liveOutput ?? '',
      reasoningActive: this.transientWorkerActivity.get(agent.id)?.reasoningActive ?? false,
      ...(quietSinceMs === null ? {} : { quietSinceMs }),
      ...(agent.kind === 'worker' ? { activityLog: [...this.workerActivityLog(agent.id)] } : {}),
      ...(desktop === undefined
        ? {}
        : { desktopControl: { label: desktop.label, colorIndex: desktop.colorIndex } }),
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      usage:
        agent.kind === 'worker'
          ? this.persistence.getWorkerUsageTotals(agent.id)
          : this.persistence.getTeamUsageTotals(agent.teamId ?? ''),
    });
  }

  private messageSummary(teamId: string, messageId: string): TeamMessageSummary {
    return this.messageSummaryFromSnapshot(this.persistence.getTeamSnapshot(teamId), messageId);
  }

  private messageSummaryFromSnapshot(
    snapshot: TeamSnapshot,
    messageId: string,
  ): TeamMessageSummary {
    const message = snapshot.messages.find(({ id }) => id === messageId);
    if (message === undefined) throw new Error('Team message not found');
    const source = snapshot.agents.find(({ id }) => id === message.sourceAgentId);
    const target = snapshot.agents.find(({ id }) => id === message.targetAgentId);
    const delivery = snapshot.deliveries.find(({ messageId: id }) => id === message.id);
    if (source === undefined || target === undefined)
      throw new Error('Team message identity missing');
    return teamMessageSummarySchema.parse({
      id: message.id,
      teamId: message.teamId,
      sourceAgentId: message.sourceAgentId,
      targetAgentId: message.targetAgentId,
      seq: message.seq,
      state: message.state,
      content: message.content,
      executionId: message.executionId,
      attemptId: message.attemptId,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      sourceKind: source.kind,
      targetKind: target.kind,
      deliveryState: delivery?.state ?? null,
      attempt: delivery?.attempt ?? 0,
    });
  }

  /** Publishes the Team now. Use for state changes and for answers to a person's action. */
  /**
   * 統合の再開など、Scheduler の外で前の仕事が終わることがある。始められる仕事が変わった時だけ回し直す:
   * 接続の空きを待つ工程は回すたびに画面を更新するので、毎回回し直すと止まらなくなる。
   */
  private notifyDependencyReadiness(teamId: string): void {
    const waits = this.persistence.getTeamDependencyViews(teamId);
    if (waits.size === 0) return;
    const ready = [...waits]
      .filter(([, views]) => teamDependenciesMet(views))
      .map(([id]) => id)
      .join(' ');
    if (this.readyDependencies.get(teamId) === ready) return;
    this.readyDependencies.set(teamId, ready);
    this.executionScheduler.notifyReadinessChanged();
  }

  private emit(taskId: string, teamId: string): void {
    const throttle = this.progressPublishes.get(teamId);
    if (throttle?.pending != null) clearTimeout(throttle.pending);
    // Recorded before publishing, so a publish that throws still opens a new progress window.
    this.progressPublishes.set(teamId, { lastPublishedAt: performance.now(), pending: null });
    this.notifyDependencyReadiness(teamId);
    this.publish(taskId, this.detail(teamId));
  }

  /**
   * Publishes Worker progress (live output, reasoning, stage labels, file changes) with trailing
   * coalescing (issue #863): the first one after a quiet interval goes out at once; later ones wait
   * for the interval to pass and then publish a single, freshly built detail with the latest state.
   * Any {@link emit} in between already carries that state and cancels the wait.
   */
  private emitProgress(taskId: string, teamId: string): void {
    const throttle = this.progressPublishes.get(teamId);
    if (throttle?.pending != null) return;
    const waitMs =
      throttle === undefined
        ? 0
        : throttle.lastPublishedAt + TEAM_PROGRESS_PUBLISH_INTERVAL_MS - performance.now();
    if (throttle === undefined || waitMs <= 0) {
      // Nothing was published within the interval: this progress goes out at once.
      this.emit(taskId, teamId);
      return;
    }
    const pending = setTimeout(() => {
      if (this.progressPublishes.get(teamId)?.pending !== pending) return;
      try {
        this.emit(taskId, teamId);
      } catch {
        // A progress notice is best effort; the Team may have been removed while it waited.
      }
    }, waitMs);
    // A pending progress notice must not keep the process alive.
    pending.unref?.();
    this.progressPublishes.set(teamId, { lastPublishedAt: throttle.lastPublishedAt, pending });
  }

  private enqueue<T>(taskId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(taskId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(action);
    this.queues.set(taskId, next);
    const cleanup = () => {
      if (this.queues.get(taskId) === next) this.queues.delete(taskId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  /**
   * 新しい作業を作る操作の順番待ち。「全部止める」の途中に来た物は、止め終わった後に並ぶ。止めた Turn と、
   * 止めている担当からの物は、待たせずに断る。停止は担当の道具が終わるのを待つので、道具に停止を待たせると、
   * 互いに待ち続ける。
   */
  private async enqueueNewWork<T>(
    taskId: string,
    assertRequester: () => void,
    action: () => Promise<T>,
  ): Promise<T> {
    assertRequester();
    for (let stop = this.teamStops.get(taskId); stop; stop = this.teamStops.get(taskId)) await stop;
    return this.enqueue(taskId, () => {
      assertRequester();
      return action();
    });
  }

  /**
   * 新しい作業を頼んだ相手が止められていたら断る関数を返す。**頼まれたその時に**作り、順番が来た時と、始める
   * 直前の `await` の後に呼ぶ。停止は、そのどちらの間にも来る。
   *
   * - Leader の道具（`contextOwner` が Turn）: 頼んだ後に停止があったか、止めた Turn からの物なら断る。
   * - 担当の道具: その担当か Team を止めている間は断る。
   * - 画面から利用者が頼んだ物: 断らない。「全部止める」より前の物は、停止が片付ける。
   */
  private requesterGuard(
    taskId: string,
    requesterAgentId: string | null,
    contextOwner?: TeamContextOwner,
  ): () => void {
    const revision = this.hireRevision(taskId);
    if (requesterAgentId !== null)
      return () => {
        const team = this.persistence.getTeamByTask(taskId);
        if (team === null) return;
        const stoppedTurnId = this.stoppedTurns.get(team.id);
        if (
          this.isStopping(team.id, requesterAgentId) ||
          (stoppedTurnId !== undefined &&
            this.persistence.getActiveTurnId(taskId) === stoppedTurnId)
        )
          throw new TeamWorkStoppedError();
      };
    if (contextOwner?.type !== 'turn') return () => undefined;
    return () => {
      if (
        this.hireRevision(taskId) !== revision ||
        this.stoppedTurns.get(taskId) === contextOwner.id
      )
        throw new TeamWorkStoppedError();
    };
  }

  /**
   * 続きから再開する操作の順番待ち。担当は終わっていて取り込みだけが残る作業には、並んだ時から印を付ける。
   * 順番を待つ間に止められても、終わった担当の成果を捨てないため。
   */
  private enqueueResume<T>(
    taskId: string,
    executionId: string | undefined,
    guard: () => void,
    action: (assertRequester: () => void) => Promise<T>,
  ): Promise<T> {
    let integrated = (): void => undefined;
    let assertRequester = guard;
    if (executionId !== undefined && this.awaitsIntegration(executionId)) {
      integrated = countUp(this.resumingIntegrations, executionId);
      const { teamId, assigneeAgentId } = this.persistence.getTeamExecution(executionId);
      assertRequester = () => {
        // この作業の停止は、取り込みが済むのを待っている。ここで断ると、待っていた成果が取り消される。
        if (!this.isStopping(teamId, assigneeAgentId)) guard();
      };
    }
    const resumed = this.enqueue(taskId, () => {
      assertRequester();
      return action(assertRequester);
    });
    void resumed.then(integrated, integrated);
    return resumed;
  }

  private awaitsIntegration(executionId: string): boolean {
    const mission = this.persistence.getTeamMissionForExecution(executionId);
    // グラフの工程は、終わった担当の結果を別の記録（hold）に残す。
    if (mission?.mode === 'graph')
      return (
        this.persistence.getTeamExecution(executionId).state === 'waiting_resume' &&
        this.graphIntegrationHoldFor(mission.id, executionId).hold !== null
      );
    const isolation = this.persistence.getTeamExecutionIsolation(executionId);
    return (
      isolation !== null &&
      this.persistence.getTeamExecution(executionId).state === 'waiting_resume' &&
      this.persistence.getTeamExecutionIsolationCompletion(executionId) !== null &&
      (isolation.phase === 'completed' ||
        isolation.phase === 'waiting_integration' ||
        (isolation.phase === 'waiting_resume' && isolation.resumeKind === 'integration'))
    );
  }

  private isoNow(): string {
    return this.now().toISOString();
  }
}

const MAX_PRIOR_TEAM_CONVERSATION_ITEMS = 24;
const MAX_PRIOR_TEAM_CONVERSATION_CHARS = 16_000;

export function priorConversationForAgent(
  snapshot: TeamSnapshot,
  agentId: string,
  beforeSeq: number,
): readonly TeamRuntimeConversationItem[] {
  const roles = new Map(snapshot.agents.map((agent) => [agent.id, agent.role]));
  const conversation = snapshot.messages
    .filter(
      (message) =>
        message.seq < beforeSeq &&
        (message.sourceAgentId === agentId || message.targetAgentId === agentId),
    )
    .sort((left, right) => right.seq - left.seq);
  const selected: TeamRuntimeConversationItem[] = [];
  let remainingChars = MAX_PRIOR_TEAM_CONVERSATION_CHARS;

  for (const message of conversation) {
    if (selected.length >= MAX_PRIOR_TEAM_CONVERSATION_ITEMS || remainingChars <= 0) break;
    const direction = message.sourceAgentId === agentId ? 'sent' : 'received';
    const otherAgentId = direction === 'sent' ? message.targetAgentId : message.sourceAgentId;
    // Masked before it is cut: the cut could part a value from its name.
    const content =
      message.content.length > remainingChars
        ? sendableTeamText(message.content).slice(-remainingChars)
        : message.content;
    if (content.length === 0) continue;
    selected.push({
      direction,
      role: roles.get(otherAgentId) ?? 'Team Agent',
      content,
    });
    remainingChars -= content.length;
  }

  return selected.reverse();
}

/** 合計の上限を先に見る。両方に届いている時に 1 件だけ上げても、続けられないため。 */
function limitStopReason(view: TeamLimitView, purpose: string): TeamLimitStopReason | null {
  const team = view.reached(null);
  if (team !== null) return teamLimitStopReason('team', team);
  const work = view.reached(purpose);
  return work === null ? null : teamLimitStopReason('work', work);
}

/** 重なりを数えながら印を付け、外す関数を返す。 */
function countUp(counts: Map<string, number>, key: string): () => void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
  return () => {
    const rest = (counts.get(key) ?? 1) - 1;
    if (rest > 0) counts.set(key, rest);
    else counts.delete(key);
  };
}

/** `work` を `deadline` まで待つ。過ぎたら `late` の理由で終わる。`work` 自体は続く。 */
async function withinStopLimit<T>(
  work: Promise<T>,
  deadline: number,
  late: () => unknown,
): Promise<T> {
  const ended = new AbortController();
  const options = { signal: ended.signal, ref: false };
  const limit = async (): Promise<never> => {
    await wait(STOP_WAIT_GRACE_MS, undefined, options);
    while (Date.now() < deadline) await wait(ORPHANED_RUN_CHECK_MS, undefined, options);
    throw late();
  };
  try {
    return await Promise.race([work, limit()]);
  } finally {
    ended.abort();
  }
}

/**
 * The runtime failure a Worker Turn reported, also when its process-tree exit then went
 * unconfirmed and replaced it (issue #548), so the attempt keeps that failure's diagnostic.
 */
function workerRuntimeFailureOf(error: unknown): WorkerRuntimeFailureError | null {
  if (error instanceof WorkerRuntimeFailureError) return error;
  if (
    error instanceof WorkerRuntimeExitUnconfirmedError &&
    error.originalError instanceof WorkerRuntimeFailureError
  )
    return error.originalError;
  return null;
}

/**
 * Whether Main confirmed the Worker runtime stopped before this error settled the execution
 * (issue #529). Watchdog timeouts and an unconfirmed process-tree exit leave that open, so a
 * worktree the CLI might still be using is never reclaimed after them.
 */
export function runtimeStopConfirmed(error: unknown): boolean {
  // Only a refusal caused by other executions' Turns leaves this execution's worktree unused.
  if (error instanceof WorkerRuntimeExitUnconfirmedError) return error.startRefused;
  return !(
    error instanceof WorkerRuntimeControlError &&
    (error.code === 'stop_unconfirmed' ||
      error.code === 'heartbeat_timeout' ||
      error.code === 'idle_timeout' ||
      error.code === 'hard_timeout')
  );
}

/**
 * Whether a direct message's runtime stop is settled (issue #1587). A direct message has no
 * worktree to protect, and the watchdog rejects with a deadline code only after `stop()` finished,
 * so those codes count as stopped here once the caller has also seen that the runtime no longer
 * counts the Turn as possibly running. `stop_unconfirmed` and an unconfirmed process-tree exit keep
 * the Worker held.
 */
export function directRuntimeStopConfirmed(error: unknown): boolean {
  if (
    error instanceof WorkerRuntimeControlError &&
    (error.code === 'heartbeat_timeout' ||
      error.code === 'idle_timeout' ||
      error.code === 'hard_timeout')
  )
    return true;
  return runtimeStopConfirmed(error);
}

/**
 * Runs a Worker step under a heartbeat lease, which catches a runtime that died. A step with a hard
 * deadline also gets an idle budget that only meaningful progress refills. Without one, neither time
 * nor silence ends the step: a Worker at work is stopped by the user or its Leader, not by a clock.
 * The lease counts only time Main was running, so waking from sleep never ends a healthy runtime.
 *
 * While a managed tool call of the step waits on the user's Approval Card, the idle clock stands
 * still (issue #573): that time is the user's, not the Worker's lack of progress, and once every
 * such wait has ended the clock goes on with the budget it had left. The heartbeat lease and the
 * hard deadline keep running through a wait, so a runtime that dies while a card is open is still
 * caught, and a step whose card is never answered still ends at its hard deadline.
 */
export function executeWithWatchdog<T>(input: {
  execute(
    observe: (event: WorkerActivityEvent) => void,
    signal: AbortSignal,
    onApprovalWait: ApprovalWaitObserver,
  ): Promise<T>;
  hardTimeoutMs?: number | undefined;
  stop(): Promise<void>;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    // Set once the step settled or a deadline expired. Nothing that arrives after that, such as a
    // late event or the end of an approval wait, starts a timer again.
    let settled = false;
    let clearHeartbeatTimer: (() => void) | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    const { hardTimeoutMs } = input;
    const heartbeatTimeoutMs = Math.min(WORKER_HEARTBEAT_TIMEOUT_MS, hardTimeoutMs ?? Infinity);
    const idleTimeoutMs = Math.min(WORKER_IDLE_TIMEOUT_MS, hardTimeoutMs ?? Infinity);
    // Approval waits still open. While there is one, `idleTimer` is stopped and `idleRemainingMs`
    // holds the idle budget the clock goes on with; otherwise `idleDeadline` is when it runs out.
    let approvalWaits = 0;
    let idleDeadline = 0;
    let idleRemainingMs = idleTimeoutMs;
    const clearTimers = (): void => {
      clearTimeout(hardTimer);
      clearHeartbeatTimer?.();
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    };
    const expire = (
      code: 'heartbeat_timeout' | 'idle_timeout' | 'hard_timeout',
      message: string,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      controller.abort(new WorkerRuntimeControlError(code, message));
      void input.stop().then(
        () => reject(new WorkerRuntimeControlError(code, `${message} after the runtime stopped`)),
        (error: unknown) =>
          reject(
            new WorkerRuntimeControlError(
              'stop_unconfirmed',
              `${message} and runtime stop was not confirmed`,
              { cause: error },
            ),
          ),
      );
    };
    const resetHeartbeat = (): void => {
      if (settled) return;
      clearHeartbeatTimer?.();
      clearHeartbeatTimer = setAwakeTimeout(
        () => expire('heartbeat_timeout', 'Worker heartbeat timed out'),
        heartbeatTimeoutMs,
      );
    };
    const startIdleClock = (budgetMs: number): void => {
      if (hardTimeoutMs === undefined) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleDeadline = performance.now() + budgetMs;
      idleTimer = setTimeout(
        () => expire('idle_timeout', 'Worker made no meaningful progress'),
        budgetMs,
      );
    };
    const resetProgress = (): void => {
      if (settled) return;
      resetHeartbeat();
      // Progress made while a card waits refills the budget; the clock starts once the wait ends.
      if (approvalWaits > 0) idleRemainingMs = idleTimeoutMs;
      else startIdleClock(idleTimeoutMs);
    };
    const onApprovalWait = (): (() => void) => {
      if (settled) return () => undefined;
      approvalWaits += 1;
      if (approvalWaits === 1) {
        idleRemainingMs = Math.max(0, idleDeadline - performance.now());
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        approvalWaits -= 1;
        if (approvalWaits === 0 && !settled) startIdleClock(idleRemainingMs);
      };
    };
    resetProgress();
    const hardTimer =
      hardTimeoutMs === undefined
        ? undefined
        : setTimeout(
            () => expire('hard_timeout', 'Worker step reached its hard deadline'),
            hardTimeoutMs,
          );
    const promise = input.execute(
      (event) => {
        if (event.type === 'heartbeat' || event.type === 'quiet') resetHeartbeat();
        else resetProgress();
      },
      controller.signal,
      onApprovalWait,
    );
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(error);
      },
    );
  });
}

export function captureGitWorkspaceFingerprint(workspacePath: string | null): {
  gitHead: string | null;
  workspaceDigest: string | null;
} {
  if (workspacePath === null) return { gitHead: null, workspaceDigest: null };
  const options = {
    encoding: 'utf8' as const,
    timeout: 5_000,
    maxBuffer: 16 * 1024 * 1024,
  };
  const git = (...args: string[]) => safeGitSpawnSync(workspacePath, args, options);
  const head = git('rev-parse', 'HEAD');
  const status = git('status', '--porcelain=v1', '-z');
  const unstaged = git('diff', '--binary', '--no-ext-diff');
  const staged = git('diff', '--cached', '--binary', '--no-ext-diff');
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z');
  if (
    head === null ||
    status === null ||
    unstaged === null ||
    staged === null ||
    untracked === null ||
    head.status !== 0 ||
    head.stdout.trim() === '' ||
    status.status !== 0 ||
    unstaged.status !== 0 ||
    staged.status !== 0 ||
    untracked.status !== 0
  )
    return { gitHead: null, workspaceDigest: null };
  const untrackedPaths = untracked.stdout
    .split('\0')
    .filter((path) => path !== '')
    .slice(0, 500);
  const untrackedHashes =
    untrackedPaths.length === 0 ? null : git('hash-object', '--', ...untrackedPaths);
  if (untrackedPaths.length > 0 && (untrackedHashes === null || untrackedHashes.status !== 0))
    return { gitHead: null, workspaceDigest: null };
  return {
    gitHead: head.stdout.trim(),
    workspaceDigest: createHash('sha256')
      .update(status.stdout)
      .update('\0')
      .update(unstaged.stdout)
      .update('\0')
      .update(staged.stdout)
      .update('\0')
      .update(untracked.stdout)
      .update('\0')
      .update(untrackedHashes?.stdout ?? '')
      .digest('hex'),
  };
}

// The most a Team message may hold (persistence `createTeamMessage`).
const TEAM_MESSAGE_CONTENT_LIMIT = 100_000;

const INTEGRATION_RESUME_ACTIVITY = '統合が止まったため、人による再開待ち（waiting_resume）';
const INTEGRATION_BLOCKED_FILE_LIMIT = 20;
/** 停止を頼んだ後、動かしている処理が残っているかを見る間隔。 */
const ORPHANED_RUN_CHECK_MS = 250;
/** 停止が返るまでの長さの上限。取り込み・担当の終わり・記録の順番のどれを待つ時も同じ。 */
const STOP_WAIT_LIMIT_MS = 60_000;
/** もう上限を過ぎていても、この長さだけは待つ。 */
const STOP_WAIT_GRACE_MS = 1_000;
const CONNECTION_CAPACITY_MESSAGE =
  '選んだAIの、1分あたりに使える量が足りないため、始められませんでした。別のAIに変えるか、使える量を増やしてから、もう一度頼んでください。';
/** 画面の文言は `TeamPolicyDialog` と合わせる。 */
const BUDGET_EXCEEDED_MESSAGE =
  'このTeamで使う量の上限に達したため、始められませんでした。続ける時は、「Teamのポリシー」の「使う量の上限」で「上限を決めない」を選んでから、もう一度お試しください。';
const LIMIT_REACHED_MESSAGE =
  '使う量の上限に達しているため、始められません。続ける時は、画面で「上げて続ける」を選んでください。ここまでの変更は残っています。';
/** Leader や Manager にも届く。 */
const LIMIT_NEEDS_USER_MESSAGE =
  '使う量の上限に達したため、途中で止めました。ここまでの変更は残っています。利用者が画面で「上げて続ける」を押すと、続きから始まります。再開・割り当て直しはせず、このことを利用者に伝えてください。Goal の途中なら、waiting ではなく continue で終えてください。担当が終わった後に、続きが自動で始まります。';
const REPEAT_NEEDS_USER_MESSAGE =
  '同じ操作を、同じ結果のまま繰り返していたため、途中で止めました。ここまでの変更は残っています。利用者が画面で「続ける」を押すと、続きから始まります。再開・割り当て直しはせず、このことを利用者に伝えてください。Goal の途中なら、waiting ではなく continue で終えてください。担当が終わった後に、続きが自動で始まります。';
const limitStoppedActivity = (reason: TeamLimitStopReason | null): string =>
  reason === 'repeated_operation'
    ? '同じ操作を繰り返していたため止まりました。ここまでの変更は残っています。'
    : '使う量の上限で止まりました。ここまでの変更は残っています。';
const DIRECT_LIMIT_MESSAGE =
  '使う量の上限に達したため、この依頼を途中で止めました。続ける時は、上限を上げてから、もう一度頼んでください。';
const DIRECT_REPEAT_MESSAGE =
  '同じ操作を繰り返していたため、この依頼を途中で止めました。続ける時は、指示を変えて、もう一度頼んでください。';
const TEAM_LIMIT_FIRST_MESSAGE =
  'Team全体の上限にも達しています。先に、Team全体の上限の知らせから続けてください。';
const TEAM_LIMIT_WAITING_NOTICE =
  'このTeamは使う量の合計の上限に達したため、順番待ちの作業は始まりません。待っても進まないので、画面で上限を上げれば続くことを利用者に伝えて終えてください。';
const WORKER_EXIT_UNKNOWN_MESSAGE =
  '前の担当が終わったことをまだ確かめられないため、再開できません。少し待つか、アプリを開き直してから、もう一度お試しください。';
const ISOLATION_QUARANTINED_MESSAGE =
  'この作業の変更は隔離中のため、再開できません。残っている変更を確かめてください。';
const GRAPH_REVIEW_BEFORE_RESUME_MESSAGE =
  '上限は上がりました。この工程の変更は隔離中のため、計画の画面で残っている変更を確かめてから、再開してください。';
const EXECUTION_STOPPED_MESSAGE = 'この作業は止められています。続ける時は、新しく頼んでください。';
const RESUME_NOT_STARTED_MESSAGE =
  '続きを始める準備ができなかったため、再開待ちに戻しました。途中までの変更は残っています。作業フォルダーとAIの接続を確かめてから、もう一度再開してください。';
const GRAPH_NOT_STARTED_MESSAGE =
  '始める前の確認で、計画・資料・作業フォルダーのどれかが合わなかったため、始めずに止めました。計画を確かめてから、画面で再開してください。';
/** 途中で中断した作業を続ける担当へ、元の依頼の前に付ける。 */
const RESUME_INSTRUCTION =
  'この作業は、前の担当が途中まで進めた所で中断しました。まず今の状態を見て、何が終わっているかを確かめてから、残りだけを続けてください。終わった操作を繰り返さないでください。送信・公開・購入・削除などの取り消せない操作は、まだ済んでいないと確かめられた時だけ行い、確かめられなければ行わずに報告してください。';
const REPEAT_RESUME_INSTRUCTION =
  '前回は、同じ操作を同じ結果のまま繰り返していたため止めました。同じ操作を続けず、別の進め方をしてください。進められない時は、理由を報告して終えてください。';

function notStartedCompletion(message: string, detail: string): WorkerCompletion {
  return workerCompletionSchema.parse({
    status: 'failed',
    summary: message,
    artifacts: [],
    verification: [
      {
        name: 'worker-start',
        outcome: 'fail',
        ...(detail === '' ? {} : { detail }),
      },
    ],
    risks: [message.slice(0, 500)],
  });
}

/**
 * `text` cut at a code-point boundary so its UTF-16 length (what zod's `max` counts) stays within
 * `maxLength`.
 */
function fitUtf16(text: string, maxLength: number): string {
  let out = '';
  for (const character of text) {
    if (out.length + character.length > maxLength) break;
    out += character;
  }
  return out;
}

/** One secret-redacted line without control characters, for text a Leader report quotes. */
function reportLine(text: string, maxLength: number): string {
  // eslint-disable-next-line no-control-regex
  return commitMessageLine(text.replace(/[\u0000-\u001f\u007f]/gu, ' '), maxLength);
}

/**
 * The Leader-facing report of an execution whose integration into the Workspace stopped (issue
 * #852): it names the conflicting files, says the Workspace was left as before, and that the
 * execution waits for a person to resume it, so it is never read as completed.
 */
export function integrationBlockedCompletion(error: unknown): WorkerCompletion {
  // A multi-repository isolation always wraps the conflict in TeamIntegrationResumeRequiredError,
  // which carries the repositories already integrated. A WorktreeIntegrationConflictError arrives
  // directly only from a single-repository Mission worktree (`queueMissionWorktreeIntegration`),
  // where there is no other repository that could have been applied: a TeamMissionWorktreeRecord
  // names exactly one repoPath. A multi-repository Mission worktree would have to wrap it the same way.
  const conflicted =
    error instanceof TeamIntegrationResumeRequiredError ||
    error instanceof WorktreeIntegrationConflictError
      ? error.conflictedFiles
      : [];
  const files = conflicted
    .slice(0, INTEGRATION_BLOCKED_FILE_LIMIT)
    .map((path) => reportLine(path, 200))
    .filter((path) => path !== '');
  const more = conflicted.length - files.length;
  const integratedRepositories =
    error instanceof TeamIntegrationResumeRequiredError
      ? error.integratedRepositories.map((label) => reportLine(label, 200)).filter((l) => l !== '')
      : [];
  const partial =
    integratedRepositories.length > 0
      ? `ただし、ほかのリポジトリ（${integratedRepositories.join(', ')}）への統合はすでに完了しており、作業場所に反映されています（部分適用）。`
      : '';
  const reason = reportLine(error instanceof Error ? error.message : String(error), 500);
  const detail =
    files.length > 0
      ? `衝突したファイル: ${files.join(', ')}${more > 0 ? ` ほか${more}件` : ''}`
      : `理由: ${reason === '' ? '不明' : reason}`;
  const summary =
    files.length > 0
      ? `Workerの変更を作業場所へ統合しようとしたところ、Gitのcherry-pickが衝突しました。Appは衝突したリポジトリのcherry-pickを中止し、そのリポジトリは統合前の状態のままです。${partial}${detail}。このexecutionはwaiting_resume（integration）で、人が衝突を解消して再開するまで完了しません。completedとして扱わないでください。`
      : `Workerの変更を作業場所へ統合できませんでした。${detail}。このexecutionはwaiting_resume（integration）で、人が再開するまで完了しません。completedとして扱わないでください。`;
  const parsed = workerCompletionSchema.safeParse({
    status: 'failed',
    summary: fitUtf16(summary, 4_000),
    artifacts: [],
    verification: [
      {
        name: 'workspace-integration',
        outcome: 'fail',
        detail: fitUtf16(detail, 2_000),
      },
    ],
    risks: ['人による再開待ち: waiting_resume (integration)'],
  });
  if (parsed.success) return parsed.data;
  // A fixed report that always fits, so the Leader still hears of the stop (and the caller's later
  // state transitions run) even if the quoted text were ever rejected.
  return workerCompletionSchema.parse({
    status: 'failed',
    summary:
      'Workerの変更を作業場所へ統合できませんでした。このexecutionはwaiting_resume（integration）で、人が再開するまで完了しません。completedとして扱わないでください。',
    artifacts: [],
    verification: [{ name: 'workspace-integration', outcome: 'fail' }],
    risks: ['人による再開待ち: waiting_resume (integration)'],
  });
}

/**
 * The Leader-facing report of an execution whose stopped integration a person resumed and that then
 * integrated (issue #852). It supersedes the earlier blocked report for the same execution.
 */
export function integrationResumedCompletion(report: WorkerReport): WorkerCompletion {
  const notice =
    '統合を再開し、Workerの変更を作業場所へ統合しました。このexecutionは完了しています。先に届いた「waiting_resume（integration）で完了しない」という報告は、この報告で置き換えてください。';
  const parsed = workerCompletionSchema.safeParse({
    status: 'succeeded',
    summary: fitUtf16(`${notice}${report.summary}`, 4_000),
    artifacts: report.artifacts,
    verification: [
      ...report.verification.slice(0, 19),
      { name: 'workspace-integration', outcome: 'pass' },
    ],
    risks: report.risks,
  });
  if (parsed.success) return parsed.data;
  return workerCompletionSchema.parse({
    status: 'succeeded',
    summary: notice,
    artifacts: [],
    verification: [{ name: 'workspace-integration', outcome: 'pass' }],
    risks: [],
  });
}

/**
 * The Worker result the Leader reads. Per-criterion reports can push it past what a Team message
 * holds; they are then left out of the message, since the task's report and done evidence keep
 * what they proved and its summary names every unmet criterion.
 */
function workerResultMessageContent(completion: WorkerCompletion): string {
  const content = JSON.stringify(completion);
  if (content.length <= TEAM_MESSAGE_CONTENT_LIMIT || completion.criteria === undefined)
    return content;
  return JSON.stringify({ ...completion, criteria: undefined });
}

/**
 * One secret-redacted line of at most `maxLength` characters (code points, so an emoji is never cut
 * in half) for a Worker commit message.
 */
export function commitMessageLine(text: string, maxLength: number): string {
  const characters = Array.from(redactSecrets(text).replace(/\s+/gu, ' ').trim());
  return characters.length <= maxLength
    ? characters.join('')
    : `${characters
        .slice(0, maxLength - 1)
        .join('')
        .trimEnd()}…`;
}

function isolationWorktreeId(executionId: string, repositoryOrdinal: number): string {
  return `${executionId}-${repositoryOrdinal}`;
}

/** The largest page `listTeamV2Activity` returns, used to replay a Team's activity log. */
const ACTIVITY_REPLAY_PAGE = 500;

const RETAINED_WORKTREE_UNMANAGED = 'この環境ではWorkerのworktreeを管理できません。';

/**
 * The reason an isolation records when the user canceled its write execution (issue #589): the
 * words the Team screen already shows for the `user_canceled` terminal reason
 * (`TERMINAL_REASON_LABELS` in renderer/lib/team-execution-display.ts).
 */
const USER_CANCELED_ISOLATION_REASON = '利用者がキャンセル';

/**
 * Why a cleanup kept a worktree without an error: a file in it stayed locked through the Windows
 * backoff, or the worktree changed after integration (Git locks and submodules are rarer).
 */
const INTEGRATED_WORKTREE_KEPT =
  'worktreeのファイルを別のプロセスが開いているか、統合の後にworktreeが変更されています';

/**
 * What stopped a cleanup that threw, for the user. A Git or file system error keeps its own words,
 * which name the file or command; anything else is an internal fault whose message says nothing to
 * the user.
 */
function integratedWorktreeCleanupError(error: unknown): string {
  if (!(error instanceof WorktreeError) || error.code === 'invalid_input')
    return 'worktreeの削除中に予期しないエラーが発生しました';
  const detail = error.message.replace(/\s+/gu, ' ').trim().slice(0, 500);
  return detail === '' ? 'worktreeの削除中にエラーが発生しました' : `削除中のエラー: ${detail}`;
}

/**
 * The isolation's reason once an integrated repository's worktree stayed on disk (issue #569). The
 * change is already in the Workspace; the worktree is listed on the Team screen (issue #544).
 */
function integratedWorktreeCleanupReason(cause: string): string {
  return `統合したworktreeを片付けられませんでした（${cause}）。変更はWorkspaceに統合済みです。Team画面の「残っているworktree」から確認・破棄できます。`;
}

/** Runs a Git step on a retained worktree, reporting its failure to the user in Japanese. */
async function retainedWorktreeGit<T>(failure: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorktreeError && error.code === 'locked')
      throw new RetainedWorktreeError(
        'このworktreeはGitでロックされているため破棄できません。git worktree unlock で解除してから破棄してください。',
        false,
        { cause: error },
      );
    if (error instanceof WorktreeError && error.code === 'too_large')
      throw new RetainedWorktreeError(
        '変更が多すぎて一覧を表示できません。「フォルダーを開く」から直接確認してください。',
        false,
        { cause: error },
      );
    if (error instanceof WorktreeError)
      throw new RetainedWorktreeError(`${failure}: ${error.message}`, false, { cause: error });
    throw error;
  }
}

/** Whether anything is at `path`, without following a link. An unreadable entry counts as present. */
async function pathPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

async function bindIsolatedMutationRoots(
  roots: TeamExecutionIsolation['roots'],
): Promise<TeamExecutionIsolation['roots']> {
  return Promise.all(
    roots.map(async (root) => {
      const binding = await workspaceMutationBinding(root.isolatedPath);
      return {
        ...root,
        isolatedPath: binding.canonicalPath,
        isolatedIdentity: binding.rootIdentityDigest,
        isolatedMutationKey: binding.workspaceKey,
      };
    }),
  );
}

function isolationLeaseBindings(
  isolation: Pick<TeamExecutionIsolationRecord, 'repositories' | 'roots'>,
): readonly {
  rootId: string;
  mutationKey: string;
  identity: string;
}[] {
  // Root keys preserve the existing mutation boundary, while the canonical repository key is
  // shared by sibling roots so two jobs can never cherry-pick into the same parent checkout.
  const repositories = isolation.repositories.map(({ ordinal, repoPath }) =>
    repositoryLeaseBinding(repoPath, ordinal),
  );
  return [...isolation.roots, ...repositories];
}

/** The integration-queue key every job that changes the parent checkout of `repoPath` holds. */
export function teamRepositoryMutationKey(repoPath: string): string {
  const canonicalKey = process.platform === 'win32' ? repoPath.toLowerCase() : repoPath;
  return createHash('sha256').update(`team-repository\0${canonicalKey}`).digest('hex');
}

function repositoryLeaseBinding(
  repoPath: string,
  ordinal: number,
): { rootId: string; mutationKey: string; identity: string } {
  const canonicalKey = process.platform === 'win32' ? repoPath.toLowerCase() : repoPath;
  return {
    rootId: `repository-${ordinal}`,
    mutationKey: teamRepositoryMutationKey(repoPath),
    identity: createHash('sha256')
      .update(`team-repository-identity\0${canonicalKey}`)
      .digest('hex'),
  };
}

function replaceIsolationRepository(
  repositories: TeamExecutionIsolation['repositories'],
  ordinal: number,
  replacement: TeamExecutionIsolation['repositories'][number],
): TeamExecutionIsolation['repositories'] {
  if (!repositories.some((repository) => repository.ordinal === ordinal))
    throw new Error(`Team isolation repository not found: ${ordinal}`);
  return repositories.map((repository) =>
    repository.ordinal === ordinal ? replacement : repository,
  );
}

function isPathInsideOrSame(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value === '' || !isEscapingRelativePath(value);
}

function isEscapingRelativePath(value: string): boolean {
  return value === '..' || value.startsWith(`..${sep}`) || isAbsolute(value);
}
