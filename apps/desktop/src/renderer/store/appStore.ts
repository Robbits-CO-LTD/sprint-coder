import {
  APPROVAL_DECISION_FAILED_MESSAGE,
  APPROVAL_POLICY_CHANGED_MESSAGE,
} from '../../approval-feedback';
import { create } from 'zustand';
import { LOCAL_WEB_SEARCH_ENABLED, MODEL_SUPPLEMENT_ENABLED } from '@sprint-coder/contracts';
import { receiveContextInput, type ContextInputState } from './context-input';
import {
  appendDisplayEvent,
  cancellationContentBytes,
  cancellationMatcher,
  displayConclusionMatcher,
  type DisplayEvent,
  type TurnDisplayOrder,
  applyTeamDetailPatch,
  publicErrorSchema,
} from '@sprint-coder/contracts';
import type {
  GraphView,
  SideChatView,
  DesktopControlActivity,
  ImageAttachmentDropEvent,
  ModelSelection,
  ResolvedCliCommand,
  SkillCatalogItem,
  TurnSkillSelection,
  TurnFailureReason,
} from '@sprint-coder/contracts';
import type {
  AccessPreset,
  AutoPermissionDecision,
  ApprovalDecision,
  ApprovalSummary,
  ChatMessage,
  ClaudeEffort,
  ContextUsage,
  CodexModelOption,
  CommandSummary,
  CommandOutputRecord,
  CommandSandboxCapability,
  FileChange,
  GeneratedImage,
  ImageAttachmentCapability,
  ImageAttachmentMetadata,
  QueuedInput,
  PermissionSettings,
  DatabaseRecovery,
  RuntimeKind,
  RuntimeStatus,
  UpdateHealth,
  ProjectSummary,
  ProjectFolder,
  ProjectFolderInput,
  TaskSummary,
  TeamDetail,
  TurnDiff,
  TurnEvent,
  TurnSnapshot,
} from '../types/sprint-coder';
import { runningAnnouncement, STAGE_LABEL } from '../lib/stages';
import { appendReasoning, pruneReasoning } from '../lib/reasoning-buffer';
import { applyFileEditFrame, clearFileEdits } from '../lib/file-edit-buffer';
import {
  canApplyOptimisticSelection,
  rollbackModelPicker,
  shouldApplyModelPickerAnswer,
  type ModelPickerSnapshot,
} from '../lib/model-picker-parity';
import {
  appendCommandOutput,
  projectCommandTail,
  type CommandTailProjection,
} from './command-projection';
import { accessPresetForNewTask, rememberAccessPreset } from '../lib/access-preset-preference';
import { findReusableUnstartedTask, type CreateTaskOptions } from '../lib/reusable-task';
import { hasEffectiveWorkspaceRoot } from '../lib/effective-workspace-root';
import { playSoundForEvent } from '../lib/ui-sound';
import {
  applyTaskTurnEvent,
  hydrateTaskTurn,
  type TaskTurnEvent,
  type TurnRuntimeState,
  type TurnStatus,
} from './task-turn-projection';

export type { TurnStatus, TurnRuntimeState } from './task-turn-projection';

export type StopAndSendResult = Readonly<{
  completed: boolean;
  draftRestored: boolean;
}>;

export type WorkspaceInfo = { path: string; name: string };

export type RuntimeState = {
  officialPersistentOffer?:
    { taskId: string; connectionId: string; token: string; expiresAtMs: number } | undefined;
  kind: RuntimeKind;
  aiConnectionRequired?: true | undefined;
  codexAvailable: boolean;
  codexReadiness: 'ready' | 'authentication_required' | 'unavailable';
  claudeAvailable: boolean;
  claudeReadiness: 'ready' | 'authentication_required' | 'unavailable';
  grokAvailable: boolean;
  grokReadiness: 'ready' | 'authentication_required' | 'unavailable';
  codexCli: ResolvedCliCommand | null;
  claudeCli: ResolvedCliCommand | null;
  grokCli: ResolvedCliCommand | null;
  model: string;
  models: CodexModelOption[];
  effort: ClaudeEffort;
  /** Codex reasoning level, already clamped by Main to the selected model's advertised set (issue
   * #6). '' means no override — the `auto` model sentinel resolves its model inside the CLI, so
   * there is no advertised set to pick from and the CLI's own per-model default applies. Kept
   * separate from `effort` because the two providers do not share a value space. */
  codexEffort: string;
  persistentOffer?: { taskId: string; token: string } | undefined;
  /** The concrete model id the Claude CLI actually resolved on the most recently completed Claude
   * turn (e.g. "claude-sonnet-5"), surfaced in the model chip's tooltip. Not per-task — mirrors
   * the rest of `RuntimeState`'s global-only design — and cleared back to undefined only by a
   * fresh `loadRuntime()` never repopulating it (it simply persists until the next Claude turn
   * completes with a resolved model). */
  resolvedModel?: string;
};

export type CommandCardState = Readonly<{
  command: CommandSummary;
  tail: CommandTailProjection;
  /** The last restore could not confirm this cached running row. Keep it for history only. */
  unconfirmedRunning?: true;
}>;

/** The Model Picker slice's shape (UI slice U1b). Declared in lib/model-picker-parity.ts alongside
 * the staleness rules that operate on it, so the picker and the store cannot disagree about what a
 * snapshot means; re-exported here because this is where callers already look for it. */
export type ModelPickerState = ModelPickerSnapshot;

// Re-exported so existing importers keep working; the definitions moved to lib/stages.ts to break
// the cycle with lib/turn-progress.ts (issue #16).
export { STAGE_LABEL, STAGE_ORDER } from '../lib/stages';

const STOPPING_ANNOUNCEMENT = '停止しています…';

export function finalStateLabel(status: TurnStatus): string {
  switch (status) {
    case 'completed':
      return '完了しました';
    case 'canceled':
      return '中止しました';
    case 'failed':
      return '失敗しました';
    case 'interrupted':
      return '中断されました（再起動時に復元されました）';
    default:
      return '';
  }
}

/** The Team policy record, mirroring `teamPolicySchema` in packages/contracts (Team v2 Core C4b).
 *
 * Spelled out here rather than imported from the renderer's ambient `TeamSummary`, which does not
 * describe the field's shape — and declared in the store, not in the dialog that edits it, so the
 * component can import it as a type without the store ever depending on a component. */
export type TeamPolicyValues = {
  maxAgentDepth: number;
  maxConcurrentExecutions: number;
  allowWorkerDirectMessages: boolean;
  budgetMode: 'bounded' | 'unlimited';
};

export type ProjectLoadState =
  'loading' | 'ready' | 'refreshing' | 'stale' | 'error' | 'unavailable';

export function projectRefreshState(
  previous: ProjectLoadState,
  outcome: 'start' | 'success' | 'failure',
): ProjectLoadState {
  if (outcome === 'success') return 'ready';
  const hasSuccessfulResult =
    previous === 'ready' || previous === 'refreshing' || previous === 'stale';
  if (outcome === 'start') return hasSuccessfulResult ? 'refreshing' : 'loading';
  return hasSuccessfulResult ? 'stale' : 'error';
}

export type PreviewFields = {
  contextLimit: string;
  desiredOutput: string;
  outputLimit: string;
  separateReservation: string;
};
type PreviewEntry = { revision: string; models: ReadonlyMap<string, PreviewFields> };

// Renderer-session only. Never mix these hints into runtime settings or turn payloads.
type AppState = {
  previewFields: ReadonlyMap<string, PreviewEntry>;
  prunePreviewFields(revisions: ReadonlyMap<string, string>): void;
  setPreviewFields(
    connectionId: string,
    revision: string,
    modelId: string,
    fields: PreviewFields,
  ): void;
  sprintCoderAvailable: boolean;
  initialized: boolean;
  loadingTasks: boolean;
  loadingMessages: boolean;
  error: string | null;

  tasks: TaskSummary[];
  projects: ProjectSummary[];
  projectLoadState: ProjectLoadState;
  projectLoadError: string | null;
  selectedTaskId: string | null;
  messagesByTask: Record<string, ChatMessage[]>;
  turnByTask: Record<string, TurnRuntimeState | undefined>;
  queuedByTask: Record<string, QueuedInput[]>;
  /** Direct-send measurement is transient and never hydrated from a task snapshot. */
  contextInput: ContextInputState | null;
  contextInputGeneration: number;
  contextUsageByTask: Record<string, ContextUsage | undefined>;
  lastSeqByTask: Record<string, number>;
  sendingByTask: Record<string, boolean>;
  supplementByTask: Record<
    string,
    { attempt: string; stopping: boolean; requested: boolean } | undefined
  >;
  stopSupplement(taskId: string, attempt: string): void;
  webSearchByTask: AppState['supplementByTask'];
  stopWebSearch(taskId: string, attempt: string): void;
  draftByTask: Record<string, string>;
  sideChatOpen: boolean;
  sideChatDraftByTask: Record<string, string>;
  sideChatQuoteByTask: Record<string, string | undefined>;
  /** A model or runtime change for this Task has not been saved by Main yet. */
  modelSelectionPendingByTask: Record<string, boolean | undefined>;
  sideChatViewByTask: Record<string, SideChatView | undefined>;
  // Optimistic send recovery owns a value only while its captured revision is still current.
  // Every user mutation and recovery advances the revision, so value-level ABA cannot roll back it.
  draftRevisionByTask: Record<string, number | undefined>;
  goalDraftRecoveryRevisionByTask: Record<string, number | undefined>;
  draftAttachmentsByTask: Record<string, ImageAttachmentMetadata[] | undefined>;
  attachmentCapabilityByTask: Record<string, ImageAttachmentCapability | undefined>;
  attachmentRequestRevisionByTask: Record<string, number | undefined>;
  attachmentAcceptanceRevisionByTask: Record<string, number | undefined>;
  attachmentBusyByTask: Record<string, boolean | undefined>;
  attachmentDropByTask: Record<
    string,
    { operationId: string; selectionIdentity: string | null | undefined } | undefined
  >;
  attachmentDropRetryByTask: Record<string, boolean | undefined>;
  desktopControlDropActivity: DesktopControlActivity | undefined;
  attachmentReconciliationByTask: Record<
    string,
    | {
        minimumRequestRevision: number;
        status: 'loading' | 'error';
        mutationError?: string;
      }
    | undefined
  >;
  attachmentErrorByTask: Record<string, string | undefined>;
  attachmentAnnouncementByTask: Record<string, string | undefined>;
  skillCatalog: SkillCatalogItem[];
  skillCatalogRevision: string | null;
  skillCatalogTaskId: string | null;
  skillSelectionByTask: Record<string, TurnSkillSelection[] | undefined>;
  // Same ownership invariant as drafts; includes asynchronous selection-persistence rollback.
  skillSelectionRevisionByTask: Record<string, number | undefined>;
  skillSelectionLoadingByTask: Record<string, boolean | undefined>;
  toolsDisabledTurnIdsByTask: Record<string, string[]>;
  activatedSkillsByTask: Record<
    string,
    { turnId: string; ref: TurnSkillSelection['ref']; name: string }[]
  >;
  workspaceByTask: Record<string, WorkspaceInfo | null | undefined>;
  permissionByTask: Record<string, PermissionSettings | undefined>;
  permissionChangeByTask: Record<string, AccessPreset | undefined>;
  approvalsByTask: Record<string, ApprovalSummary[]>;
  approvalHistoryByTask: Record<string, ApprovalSummary[]>;
  autoDecisionsByTask: Record<string, AutoPermissionDecision[]>;
  autoDecisionCountsByTask: Record<string, AutoDecisionCountState>;
  awaitingTurnIdsByTask: Record<string, ReadonlySet<string>>;
  displayOrdersByTask: Record<string, ReadonlyMap<string, TurnDisplayOrder>>;
  // Reference the validated row itself. A replaced row cannot inherit a previous draft action.
  terminalTurnsByTask: Record<string, ReadonlyMap<string, ChatMessage | null>>;
  commandsByTask: Record<string, CommandCardState[]>;
  turnDiffByTask: Record<string, TurnDiff | undefined>;
  /** Turns a restart closed as interrupted, from the task snapshot (issue #842). */
  interruptedTurnIdsByTask: Record<string, readonly string[]>;
  /**
   * Turns that ended `canceled` (stopped) with a card withdrawn unanswered, from the snapshot and
   * live `turn.completed` (issue #1285). Their withdrawn cards are not marked in the history.
   */
  canceledTurnIdsByTask: Record<string, readonly string[]>;
  turnFailuresByTask: Record<string, Readonly<Record<string, TurnFailureReason>>>;
  turnOutcomesByTask: Record<
    string,
    ReadonlyMap<string, NonNullable<TurnSnapshot['turnOutcomes']>[number]['state']>
  >;
  latestFailedTurnIdByTask: Record<string, string | null | undefined>;
  /** Images generated per task, oldest first (issue #11). Metadata only — bytes are fetched by the
   * card that displays them, so switching tasks never drags base64 through the store. */
  imagesByTask: Record<string, GeneratedImage[]>;
  /** Files each Turn changed, newest last (issue #37). Keyed by task and kept in arrival order,
   * which is the order the edits actually happened. */
  fileChangesByTask: Record<string, { seq: number; turnId: string; changes: FileChange[] }[]>;
  /** The Task whose live file bodies are currently buffered (issue #39). The bodies themselves live
   * in lib/file-edit-buffer.ts; this is only the signal that there is something to show. */
  liveEditTaskId: string | null;
  resolvingApprovalIds: Record<string, boolean | undefined>;
  pendingOptimisticIdByTask: Record<string, string | undefined>;
  teamByTask: Record<string, TeamDetail | null | undefined>;
  teamViewOpen: boolean;
  teamLoadFailedByTask: Record<string, boolean>;
  /** The graph panel opens on request, never from a button: Main's `graphsUpdated` push raises one
   * for the selected Task the moment a graph tool rendered a diagram, and the inline graph card in
   * the transcript raises one again after the panel was closed. `nonce` distinguishes repeats. */
  graphOpenRequest: { taskId: string; nonce: number } | null;
  /** Saved graph versions per Task, newest first, loaded with the Task and kept current from
   * `graphsUpdated`. An inline anchor only becomes a card when it names one of these, and a Task
   * whose transcript carries no anchor (a graph from before anchors existed) gets a saved-graph
   * card instead, so no graph is ever unreachable. */
  graphVersionsByTask: Record<string, GraphVersionRef[] | undefined>;
  /** Whether `graphVersionsByTask` can be trusted yet: an anchor is only judged forged once the
   * history has actually loaded; while it loads, or if it cannot be read, the card shows a
   * placeholder rather than either a card or the raw anchor. */
  graphVersionsStateByTask: Record<string, GraphVersionsState | undefined>;
  teamBusy: boolean;
  teamBusyByTask: Record<string, boolean>;
  /** 停止を頼んで終わるのを待っている物。全部の停止は Task、1 人の停止は担当の ID で引く。停止はほかの
   * 操作（`teamBusy`）を待たないので、別に持つ。 */
  teamStopping: Readonly<Record<string, true>>;
  projectSwitchingByTask: Record<string, boolean | undefined>;

  /** Runtime (Mock/Codex) selection surfaced by the Composer runtime chip (FR-SET-03).
   * Defaults to Mock/unavailable until `settings.getRuntime` resolves (or forever if the
   * backend hasn't wired the `settings` API yet — see `loadRuntime`). */
  runtime: RuntimeState;
  runtimeDetectionStatus: 'checking' | 'ready' | 'failed';

  /** Flag + canonical selection for the multi-provider Model Picker (UI slice U1b). */
  modelPicker: ModelPickerState;

  /** Whether any reasoning has arrived for a turn (issue #17). Only a boolean and a truncation flag
   * live in the store — the text itself stays in lib/reasoning-buffer.ts, because putting it here
   * would make every fragment a store update and every update a re-render of every subscriber. */
  reasoningSeenByTurn: Record<string, { seen: boolean; truncated: boolean } | undefined>;
  /** What this launch's database recovery pass did, once `app.getInfo()` resolves (issue #9).
   * Absent until then, and absent forever if the backend predates the field. */
  recovery: DatabaseRecovery | null;
  /** Installed application version reported by Electron. Null until app.getInfo resolves. */
  appVersion: string | null;
  commandSandbox: CommandSandboxCapability | null;
  /** Whether the recovery notice has been dismissed. A launch-scoped fact, so acknowledging it
   * should not require persistence — it simply stops being shown for this session. */
  recoveryAcknowledged: boolean;
  settingsWorkspaceV2: boolean;
  projectMultiFolderUx: boolean;
  /** Latest Runtime process liveness, pushed by main. Null until the first transition. */
  runtimeStatus: RuntimeStatus | null;
  persistentToken: string | null;
  persistentTurnByTask: Record<string, string | undefined>;
  /** The Turn whose live CLI has gone silent, and since when. Never persisted. */
  quietTurnByTask: Record<string, { turnId: string; sinceMs: number } | undefined>;
  receiveRuntimeStatus(status: RuntimeStatus): void;
  setPersistent(enabled: boolean): void;
  /** Persisted updater health. Raw updater errors and local paths never cross into Renderer. */
  updateHealth: UpdateHealth | null;

  /** Latest stage/turn-completion announcement text for the aria-live region (NFR-A11Y-03). */
  stageAnnouncement: string;
  /** Ephemeral toast for non-fatal notices (e.g. STEER_STALE). */
  toast: { id: number; message: string } | null;

  init(): Promise<void>;
  loadRuntime(): Promise<boolean>;
  refreshRuntimeDetection(): Promise<void>;
  loadModelPicker(taskId: string): Promise<void>;
  setModelSelection(taskId: string, selection: ModelSelection): Promise<void>;
  acknowledgeRecovery(): void;
  setRuntime(kind: RuntimeKind): Promise<void>;
  setModel(model: string): Promise<void>;
  setEffort(effort: ClaudeEffort): Promise<void>;
  setCodexEffort(effort: string): Promise<void>;
  setAccessPreset(taskId: string, preset: AccessPreset): Promise<void>;
  resolveApproval(
    taskId: string,
    approvalId: string,
    decision: ApprovalDecision,
    userInputSelection?: number,
    grantScope?: 'app',
  ): Promise<string | undefined>;
  selectTask(taskId: string): Promise<void>;
  /** Opens the unstarted Task in the same place when one exists; `reuseUnstarted: false` always
   * makes a new Task (for callers that write into the Task they get back). */
  createTask(projectId?: string, options?: CreateTaskOptions): Promise<TaskSummary | null>;
  refreshProjects(): Promise<void>;
  createProject(name: string, folders?: ProjectFolderInput[]): Promise<ProjectSummary | null>;
  pickProjectFolders(): Promise<
    { canceled: true } | { canceled: false; folders: Array<{ path: string; label: string }> }
  >;
  listProjectFolders(projectId: string): Promise<ProjectFolder[] | null>;
  replaceProjectFolders(
    projectId: string,
    expectedRevision: number,
    folders: ProjectFolderInput[],
  ): Promise<ProjectSummary | null>;
  setProjectSwitching(taskId: string, switching: boolean): void;
  updateProject(
    projectId: string,
    expectedRevision: number,
    patch: { name?: string; archived?: boolean },
    onFailure?: (message: string) => void,
  ): Promise<ProjectSummary | null>;
  selectTaskWorkspace(taskId: string): Promise<void>;
  assignTaskToProject(
    taskId: string,
    projectId: string,
    onlyUnstarted?: boolean,
  ): Promise<TaskSummary | null>;
  unassignTaskFromProject(taskId: string, onlyUnstarted?: boolean): Promise<TaskSummary | null>;
  renameTask(taskId: string, title: string): Promise<void>;
  setPinned(taskId: string, pinned: boolean): Promise<void>;
  /** Resolves to null when done, or to the reason Main refused (an archive of a Task still moving). */
  setArchived(taskId: string, archived: boolean): Promise<string | null>;
  /** Reads afresh from Main what still moves in the Task, and keeps it on the Task (issue #1225). */
  refreshTaskRunningWork(taskId: string): Promise<void>;
  /**
   * Stops every command still running in the Task, those earlier Turns left running included.
   * Resolves to null when stopped, or to the reason it could not be confirmed.
   */
  stopTaskCommands(taskId: string): Promise<string | null>;
  setGoal(taskId: string, goal: string): Promise<void>;
  startGoal(taskId: string, objective: string): Promise<boolean>;
  restoreFailedGoalDraft(taskId: string, expectedRevision: number, text: string): boolean;
  pauseGoal(taskId: string): Promise<void>;
  resumeGoal(taskId: string): Promise<void>;
  clearGoal(taskId: string): Promise<void>;
  toggleTeamView(taskId: string): Promise<void>;
  /**
   * Asks again for the updates of the selected Task's Team after they stopped arriving. The mark
   * that they stopped stays until an update does arrive, and is set again when this fails too.
   */
  retryTeamUpdates(taskId: string): void;
  // No hireTeamWorker/sendTeamMessage actions here: the Leader hires and dispatches Workers on
  // its own during its Turn (FR-TEAM-06/13, main/team-tools.ts) — the user only ever converses
  // with the Leader through the normal Turn actions below. `window.sprintCoder.teams.hireWorker`/
  // `sendToWorker` IPC still exist (main/ipc.ts keeps them wired), they're just never called from
  // the renderer anymore. `stopTeamWorker`/`stopAllTeamWorkers` stay: FR-TEAM-13 keeps stop as a
  // user override.
  stopTeamWorker(taskId: string, agentId: string): Promise<void>;
  resumeTeamMission(taskId: string, missionId: string): Promise<void>;
  resumeTeamExecution(taskId: string, executionId: string): Promise<void>;
  resumeTeamExecutionIntegration(taskId: string, executionId: string): Promise<void>;
  stopAllTeamWorkers(taskId: string): Promise<void>;
  /**
   * 上限か繰り返しで止まった作業を続ける。`executionId` が `null` なら Team の合計を上げる。
   * `instruction` は、指示を変えて続ける時だけ。
   */
  continueTeamPastLimit(
    taskId: string,
    executionId: string | null,
    /** 画面に見せていた Team の版。二度押しても、上がるのは 1 回だけになる。 */
    expectedRevision: number,
    instruction?: string,
  ): Promise<void>;
  /** 上限で止まった作業を、ここで終える。取り消しと同じで、ほかの操作を待たない。 */
  endTeamExecutionAtLimit(taskId: string, executionId: string): Promise<void>;
  /** 前の数え方の Team を、使った量で止める形に切り替える。 */
  switchTeamLimitRule(
    taskId: string,
    expectedRevision: number,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Writes the whole policy under an optimistic-concurrency check (Team v2 Core C4b).
   *
   * Resolves rather than throws, and reports the failure to the CALLER instead of the global
   * `error` banner: the only caller is a modal form that has to stay open, keep the user's edits
   * and show the reason inline. A rejected save writes nothing to `teamByTask`. */
  updateTeamPolicy(
    taskId: string,
    policy: TeamPolicyValues,
    expectedRevision: number,
    /** 「上限を決めない」から「決める」に戻す時、これまでに使った分も数えるか。 */
    countPastUsage?: boolean,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  setDraft(taskId: string, text: string): void;
  requestGraphOpen(taskId: string): void;
  loadGraphVersions(taskId: string): Promise<void>;
  noteGraphVersion(view: GraphView): void;
  refreshDraftAttachments(taskId: string, readCapability?: boolean): Promise<void>;
  pickDraftAttachment(taskId: string): Promise<void>;
  pasteDraftAttachment(taskId: string): Promise<void>;
  receiveAttachmentDrop(event: ImageAttachmentDropEvent): Promise<void>;
  setAttachmentError(taskId: string, message: string | undefined): void;
  removeDraftAttachment(taskId: string, attachmentId: string): Promise<boolean>;
  loadSkills(): Promise<void>;
  setSkillSelection(taskId: string, skills: TurnSkillSelection[]): Promise<void>;
  refreshSkillSelection(taskId: string): Promise<boolean>;
  /** Failure text for this request, or null when no separate error alert is needed. */
  startTurn(
    taskId: string,
    text: string,
    skills?: readonly TurnSkillSelection[],
    attachmentIds?: readonly string[],
    officialPersistentToken?: string,
    withModelId?: boolean,
    withWebSearch?: boolean,
    source?: 'advice',
  ): Promise<string | null>;
  queueMessage(
    taskId: string,
    text: string,
    skills?: readonly TurnSkillSelection[],
    source?: 'advice',
  ): Promise<boolean>;
  steerMessage(taskId: string, text: string, expectedTurnId: string): Promise<void>;
  stopAndSend(
    taskId: string,
    text: string,
    skills?: readonly TurnSkillSelection[],
    source?: 'advice',
  ): Promise<StopAndSendResult>;
  cancelActiveTurn(taskId: string, startNextQueued?: boolean): Promise<boolean>;
  showToast(message: string): void;
  dismissToast(): void;
  dismissError(): void;
};

// Reasoning is subscribed once for the window's lifetime, guarded like the other subscriptions
// above. Without the guard, `init()` — called from an effect with `[]` deps — registers a second
// listener under StrictMode's deliberate double-invocation in dev, and every fragment is appended
// twice. Caught by looking at the rendered panel: every paragraph was duplicated.
let contextInputUnsubscribe: (() => void) | undefined;
let reasoningUnsubscribe: (() => void) | null = null;
let fileEditUnsubscribe: (() => void) | null = null;
let taskUpdateUnsubscribe: (() => void) | null = null;
let updateHealthUnsubscribe: (() => void) | null = null;
let runtimeStatusUnsubscribe: (() => void) | null = null;
let currentUnsubscribe: (() => void) | null = null;
let currentTeamUnsubscribe: (() => void) | null = null;
let taskSelectionGeneration = 0;
let skillCatalogRequest = 0;
// Advances only when the selected Task actually changes. A same-Task re-select (the Turn seq-gap
// resync) must not look like a switch to an in-flight Team operation, but A -> B -> A still does.
let taskSwitchGeneration = 0;
const skillSelectionReads = new Map<string, { generation: number; result: Promise<boolean> }>();
const skillSelectionWrites = new Map<
  string,
  { tail: Promise<void>; committed: TurnSkillSelection[] | undefined }
>();
let projectRefreshToken = 0;
let currentSubscribedTaskId: string | null = null;
const draftSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

export const PERMISSION_CHANGE_PENDING_MESSAGE =
  '権限の変更が完了するまで送信できません。確認ダイアログが開いている場合は回答してください。';

export function attachmentDraftIsUnresolved(
  state: Pick<
    AppState,
    'attachmentBusyByTask' | 'attachmentDropByTask' | 'attachmentReconciliationByTask'
  >,
  taskId: string,
): boolean {
  return (
    state.attachmentBusyByTask[taskId] === true ||
    state.attachmentDropByTask[taskId] !== undefined ||
    state.attachmentReconciliationByTask[taskId] !== undefined
  );
}

function notifyPendingPermissionChange(state: AppState, taskId: string): boolean {
  if (state.permissionChangeByTask[taskId] === undefined) return false;
  state.showToast(PERMISSION_CHANGE_PENDING_MESSAGE);
  return true;
}

function cancelDraftSave(taskId: string) {
  const existing = draftSaveTimers.get(taskId);
  if (existing === undefined) return false;
  clearTimeout(existing);
  return draftSaveTimers.delete(taskId);
}

function persistDraftDebounced(taskId: string, text: string) {
  if (!window.sprintCoder || typeof window.sprintCoder.tasks.setDraft !== 'function') return;
  cancelDraftSave(taskId);
  draftSaveTimers.set(
    taskId,
    setTimeout(() => {
      draftSaveTimers.delete(taskId);
      void window.sprintCoder?.tasks.setDraft(taskId, text).catch(() => undefined);
    }, 400),
  );
}

function clearSubmittedDraft(state: AppState, taskId: string, revision: number) {
  return {
    draftByTask: { ...state.draftByTask, [taskId]: '' },
    draftRevisionByTask: { ...state.draftRevisionByTask, [taskId]: revision },
    goalDraftRecoveryRevisionByTask: {
      ...state.goalDraftRecoveryRevisionByTask,
      [taskId]: undefined,
    },
  };
}

/** Restores a task's draft from the backend (FR-COMP, §12.3) unless the in-memory draft has
 * already been touched this session — the local value always wins over a backend refetch. */
async function restoreDraft(
  taskId: string,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
  get: () => AppState,
) {
  if (!window.sprintCoder || typeof window.sprintCoder.tasks.getDraft !== 'function') return;
  if (get().draftByTask[taskId] !== undefined) return;
  try {
    const draft = await window.sprintCoder.tasks.getDraft(taskId);
    if (get().selectedTaskId === taskId && get().draftByTask[taskId] === undefined) {
      apply((state) => ({ draftByTask: { ...state.draftByTask, [taskId]: draft } }));
    }
  } catch {
    // Keep the draft unread so a later selection can retry without overwriting saved text.
  }
}

function restoreSkillSelection(
  taskId: string,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
  get: () => AppState,
): Promise<boolean> {
  const revision = get().skillSelectionRevisionByTask[taskId];
  const api = window.sprintCoder?.skills;
  if (
    typeof api?.getDraftSelection !== 'function' ||
    get().skillSelectionByTask[taskId] !== undefined
  )
    return Promise.resolve(true);
  const generation = taskSwitchGeneration;
  const previous = skillSelectionReads.get(taskId);
  if (previous?.generation === generation) return previous.result;
  const result: Promise<boolean> = Promise.resolve()
    .then(() => api.getDraftSelection(taskId))
    .then(
      (skills) => {
        if (
          skillSelectionReads.get(taskId)?.result !== result ||
          taskSwitchGeneration !== generation ||
          get().selectedTaskId !== taskId ||
          get().skillSelectionRevisionByTask[taskId] !== revision
        )
          return false;
        apply((state) => ({
          skillSelectionByTask: { ...state.skillSelectionByTask, [taskId]: skills },
        }));
        return true;
      },
      () => false,
    )
    .finally(() => {
      if (skillSelectionReads.get(taskId)?.result !== result) return;
      skillSelectionReads.delete(taskId);
      apply((state) => ({
        skillSelectionLoadingByTask: { ...state.skillSelectionLoadingByTask, [taskId]: false },
      }));
    });
  skillSelectionReads.set(taskId, { generation, result });
  apply((state) => ({
    skillSelectionLoadingByTask: { ...state.skillSelectionLoadingByTask, [taskId]: true },
  }));
  return result;
}

/** Resolves a display-ready workspace chip value for a task, preferring the dedicated
 * `workspace.get` API and falling back to `TaskSummary.workspacePath` when the backend hasn't
 * wired the dedicated endpoint yet. */
async function loadWorkspace(
  taskId: string,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
  get: () => AppState,
  workspaceRevisionIsCurrent: () => boolean,
) {
  if (!window.sprintCoder) return;
  const task = get().tasks.find((candidate) => candidate.id === taskId);
  if (task === undefined) return;
  const previousWorkspace = get().workspaceByTask[taskId];
  const isCurrent = () =>
    workspaceRevisionIsCurrent() &&
    get().tasks.find((candidate) => candidate.id === taskId)?.projectId === task.projectId &&
    get().workspaceByTask[taskId] === previousWorkspace;
  if (typeof window.sprintCoder.workspace?.get === 'function') {
    try {
      const workspace = await window.sprintCoder.workspace.get(taskId);
      if (!isCurrent()) return;
      apply((state) => ({ workspaceByTask: { ...state.workspaceByTask, [taskId]: workspace } }));
      return;
    } catch {
      // Fall through to the TaskSummary-derived fallback below.
    }
  }
  // A Project may retain the standalone path for later unassignment. Only Main can say
  // whether that path is still available through the legacy Project fallback.
  if (!isCurrent()) return;
  const workspacePath = task.projectId === null ? task.workspacePath : null;
  if (workspacePath) {
    const name = workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspacePath;
    apply((state) => ({
      workspaceByTask: { ...state.workspaceByTask, [taskId]: { path: workspacePath, name } },
    }));
  } else {
    apply((state) => ({ workspaceByTask: { ...state.workspaceByTask, [taskId]: null } }));
  }
}

async function loadPermission(
  taskId: string,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
  get: () => AppState,
) {
  if (!window.sprintCoder || typeof window.sprintCoder.permissions?.get !== 'function') return;
  try {
    const permission = await window.sprintCoder.permissions.get(taskId);
    if (get().selectedTaskId !== taskId) return;
    apply((state) => ({
      permissionByTask: { ...state.permissionByTask, [taskId]: permission },
    }));
  } catch {
    // Non-fatal: keep the deny-by-default Ask preset while task data remains usable.
  }
}

/** Hands out a start-order token to every canonical-selection read and write (UI slice U2).
 *
 * The `models` calls are plain promises with no ordering guarantee of their own, and three things
 * race for the same one-slot snapshot: the per-Task read on switch, the re-read after a legacy
 * Runtime/Model write, and the V2 picker's own write. Comparing the token an answer was issued
 * under against the newest one issued makes "an older intent must not land on a newer one"
 * decidable without the callers knowing about each other. */
let modelPickerToken = 0;

/** Re-reads the canonical selection after a *legacy* Runtime/Model write (UI slice U1b).
 *
 * Both surfaces can be on screen at once — the Settings dialog's native model select and the V2
 * picker in the Composer — and Main derives one from the other, so a legacy write silently moves
 * what the V2 picker should be showing as selected. No-ops before a Task is selected, because there
 * is no per-Task selection to re-read yet. */
async function refreshModelPicker(get: () => AppState): Promise<void> {
  const taskId = get().selectedTaskId;
  if (taskId === null) return;
  await get().loadModelPicker(taskId);
}

function subscribeToTask(
  taskId: string,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
  get: () => AppState,
  afterSeq?: number,
) {
  if (currentUnsubscribe) {
    currentUnsubscribe();
    currentUnsubscribe = null;
  }
  currentSubscribedTaskId = taskId;
  if (!window.sprintCoder) return;
  const generation = taskSelectionGeneration;
  const listener = (ev: TurnEvent) => {
    // Ignore stray events if the user has since switched tasks and this callback
    // has not been torn down yet (defensive; unsubscribe should prevent this).
    if (
      currentSubscribedTaskId !== taskId ||
      generation !== taskSelectionGeneration ||
      ev.taskId !== taskId
    )
      return;
    const lastSeq = get().lastSeqByTask[taskId] ?? 0;
    if (ev.seq <= lastSeq) return;
    if (ev.seq > lastSeq + 1) {
      void get().selectTask(taskId);
      return;
    }
    handleTurnEvent(taskId, ev, apply);
    if ('turnId' in ev && get().turnByTask[taskId]?.turnId === ev.turnId) playSoundForEvent(ev);
    if (ev.type === 'turn.completed') void get().loadSkills();
  };
  currentUnsubscribe =
    afterSeq !== undefined
      ? window.sprintCoder.turns.subscribe(taskId, listener, { afterSeq })
      : window.sprintCoder.turns.subscribe(taskId, listener);
}

// A cancellation binds a snapshot to the messages read in that selection. A same-Task
// refresh keeps that pair on screen until it can replace both together.
function invalidateCancellationOrders(state: AppState, taskId: string) {
  const orders = state.displayOrdersByTask[taskId];
  if (!orders) return state.displayOrdersByTask;
  let remaining: Map<string, TurnDisplayOrder> | undefined;
  for (const [turnId, { conclusion }] of orders) {
    if (!conclusion || !('kind' in conclusion)) continue;
    remaining ??= new Map(orders);
    remaining.delete(turnId);
  }
  if (!remaining) return state.displayOrdersByTask;
  return { ...state.displayOrdersByTask, [taskId]: remaining };
}

// Snapshot and messages are separate reads. Index each once, including
// duplicate IDs, so checking many canceled turns never rescans the history.
function cancellationCandidates(
  taskId: string,
  snapshot: TurnSnapshot,
  messages: readonly ChatMessage[],
) {
  const rows = new Map<string, ChatMessage | null>();
  for (const row of messages) rows.set(row.id, rows.has(row.id) ? null : row);
  const unique = new Map<string, TurnDisplayOrder | null>();
  for (const order of snapshot.displayOrders ?? [])
    unique.set(order.turnId, unique.has(order.turnId) ? null : order);
  const known = new Set(snapshot.knownTurnIds);
  const excluded = new Set([
    snapshot.activeTurn?.turnId,
    snapshot.latestFailedTurnId,
    ...(snapshot.terminalTurns ?? []).map((row) => row.turnId),
    ...(snapshot.interruptedTurnIds ?? []),
    ...(snapshot.turnFailures ?? []).map((failure) => failure.turnId),
  ]);
  const candidates = new Map<TurnDisplayOrder, ChatMessage>();
  for (const order of unique.values()) {
    const proof = order?.conclusion;
    if (!order || !proof || !('kind' in proof) || !proof.contentSha256) continue;
    const row = rows.get(proof.messageId);
    if (
      order.taskId === taskId &&
      known.has(order.turnId) &&
      !excluded.has(order.turnId) &&
      proof.seq <= snapshot.lastSeq &&
      proof.seq > order.throughSeq &&
      order.parts.some((part) => part.kind === 'command') &&
      row?.taskId === taskId &&
      row.turnId === order.turnId &&
      row.author === 'assistant' &&
      row.workContent == null
    )
      candidates.set(order, row);
  }
  return candidates;
}

// Keep only selection-local references. Encode one answer at a time, and
// recheck both the exact row and its display range at the atomic commit.
async function verifyCancellationOrders(
  taskId: string,
  snapshot: TurnSnapshot,
  messages: readonly ChatMessage[],
  isCurrent: () => boolean,
) {
  const { lastSeq } = snapshot;
  const verified = new Map<TurnDisplayOrder, (row: ChatMessage) => boolean>();
  for (const [order, row] of cancellationCandidates(taskId, snapshot, messages)) {
    if (!isCurrent()) break;
    const proof = order.conclusion;
    if (!proof || !('kind' in proof)) continue;
    const { content } = row;
    const range = JSON.stringify(order);
    try {
      const digest = await crypto.subtle.digest('SHA-256', cancellationContentBytes(content));
      if (!isCurrent()) break;
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(
        '',
      );
      if (hex === proof.contentSha256 && row.content === content)
        verified.set(
          order,
          (current) =>
            current === row && row.content === content && JSON.stringify(order) === range,
        );
    } catch {
      // Missing Web Crypto or a rejected digest leaves this row in legacy placement.
    }
  }

  return () => {
    const accepted = new Set<TurnDisplayOrder>();
    if (isCurrent() && snapshot.lastSeq === lastSeq)
      for (const [order, row] of cancellationCandidates(taskId, snapshot, messages))
        if (verified.get(order)?.(row)) accepted.add(order);
    return accepted;
  };
}

function restoredTerminals(
  taskId: string,
  snapshot: TurnSnapshot,
  messages: readonly ChatMessage[],
) {
  const result = new Map<string, ChatMessage | null>();
  if (!snapshot.terminalTurns?.length) return result;
  const rows = new Map<string, ChatMessage | null>();
  for (const row of messages) rows.set(row.id, rows.has(row.id) ? null : row);
  const known = snapshot.knownTurnIds && new Set(snapshot.knownTurnIds);
  const excluded = new Set([
    snapshot.activeTurn?.turnId,
    snapshot.latestFailedTurnId,
    ...(snapshot.canceledTurnIds ?? []),
    ...(snapshot.interruptedTurnIds ?? []),
    ...(snapshot.turnFailures ?? []).map((failure) => failure.turnId),
  ]);
  for (const { turnId, state, assistantMessageId } of snapshot.terminalTurns) {
    const row = rows.get(assistantMessageId);
    result.set(
      turnId,
      state === 'completed' &&
        known?.has(turnId) &&
        !excluded.has(turnId) &&
        row?.taskId === taskId &&
        row.turnId === turnId &&
        row.author === 'assistant' &&
        (!result.has(turnId) || result.get(turnId) === row)
        ? row
        : null,
    );
  }
  return result;
}

function extendDisplayOrder(state: AppState, event: DisplayEvent) {
  const { taskId, turnId } = event;
  const orders = state.displayOrdersByTask[taskId];
  const previous = orders?.get(turnId);
  const order = appendDisplayEvent(previous, event);
  if (!order || previous === order) return {};
  return {
    displayOrdersByTask: {
      ...state.displayOrdersByTask,
      [taskId]: new Map(orders).set(turnId, order),
    },
  };
}

function upsertCommand(
  cards: readonly CommandCardState[],
  command: CommandSummary,
): CommandCardState[] {
  const existing = cards.find((card) => card.command.id === command.id);
  // A command ID starts once. Replaying its old start cannot override a terminal row
  // or confirm a cached start that was absent from the latest list.
  if (
    command.state === 'running' &&
    existing &&
    (existing.unconfirmedRunning ||
      existing.command.finishedAt != null ||
      isTerminalCommand(existing.command))
  )
    return [...cards];
  const next: CommandCardState = {
    command,
    tail: existing?.tail ?? { lines: Object.freeze([]), lastOutputSeq: 0 },
  };
  return [...cards.filter((card) => card.command.id !== command.id), next].sort((left, right) =>
    left.command.createdAt.localeCompare(right.command.createdAt),
  );
}

function isTerminalCommand({ state }: CommandSummary): boolean {
  return (
    state === 'exited' || state === 'canceled' || state === 'failed' || state === 'interrupted'
  );
}

function mergeRestoredCommands(
  restored: readonly CommandCardState[],
  live: readonly CommandCardState[],
): CommandCardState[] {
  const merged = new Map(restored.map((card) => [card.command.id, card]));
  for (const card of live) {
    const persisted = merged.get(card.command.id);
    if (persisted === undefined) {
      merged.set(
        card.command.id,
        card.command.state === 'running' ? { ...card, unconfirmedRunning: true } : card,
      );
      continue;
    }
    const newerTail = card.tail.lastOutputSeq > persisted.tail.lastOutputSeq ? card : persisted;
    // A longer cached tail does not attest process liveness. Use the list for
    // current state, but never roll back a known terminal command on replay.
    const command =
      isTerminalCommand(card.command) && !isTerminalCommand(persisted.command)
        ? card.command
        : persisted.command;
    merged.set(card.command.id, { command, tail: newerTail.tail });
  }
  return [...merged.values()].sort((left, right) =>
    left.command.createdAt.localeCompare(right.command.createdAt),
  );
}

export function removeAcceptedAttachmentDrafts(
  drafts: readonly ImageAttachmentMetadata[],
  accepted: readonly ImageAttachmentMetadata[],
): ImageAttachmentMetadata[] {
  if (accepted.length === 0) return [...drafts];
  const acceptedIds = new Set(accepted.map(({ id }) => id));
  return drafts.filter(({ id }) => !acceptedIds.has(id));
}

function upsertApprovalHistory(
  approvals: readonly ApprovalSummary[],
  approval: ApprovalSummary,
): ApprovalSummary[] {
  return [...approvals.filter(({ id }) => id !== approval.id), approval].sort((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
}

/** How many Auto decision rows a Task keeps in memory, per kind (issue #863): the newest 200
 * denials and the newest 200 other decisions — the same sets a reload reads back
 * (`listAutoPermissionDecisions`). Denials are kept apart so a stream of allows cannot push them
 * out of the audit. How many decisions a Turn had is counted separately, so a row that falls out
 * of this window still counts in the Turn's summary. */
export const AUTO_DECISION_RETAIN_LIMIT = 200;

export type AutoDecisionTally = { allow: number; allowOnce: number; deny: number };
/** Every Auto decision of a Task counted per Turn. `throughSeq` is the newest decision event
 * counted, so a replayed or already-loaded event is not counted twice. */
export type AutoDecisionCountState = {
  throughSeq: number;
  byTurn: Record<string, AutoDecisionTally>;
};

/**
 * Appends live Auto decisions in arrival order (issue #863). They arrive as turn events in `seq`
 * order, so no sort is needed; a decision already held (same id) is replaced in place, and the
 * oldest rows beyond {@link AUTO_DECISION_RETAIN_LIMIT} of their kind (denial, or anything else)
 * are dropped. A long Team run records thousands, and the old filter-and-sort over an unbounded
 * list on every event was the renderer's main cost.
 */
export function appendAutoDecisions(
  decisions: readonly AutoPermissionDecision[],
  incoming: readonly AutoPermissionDecision[],
): AutoPermissionDecision[] {
  const next = [...decisions];
  const indexById = new Map(next.map(({ id }, index) => [id, index]));
  for (const decision of incoming) {
    const index = indexById.get(decision.id);
    if (index === undefined) {
      indexById.set(decision.id, next.length);
      next.push(decision);
    } else next[index] = decision;
  }
  const denials = next.filter(({ decision }) => decision === 'deny').length;
  let dropDenials = Math.max(0, denials - AUTO_DECISION_RETAIN_LIMIT);
  let dropOthers = Math.max(0, next.length - denials - AUTO_DECISION_RETAIN_LIMIT);
  if (dropDenials === 0 && dropOthers === 0) return next;
  return next.filter(({ decision }) => {
    if (decision === 'deny') return dropDenials-- <= 0;
    return dropOthers-- <= 0;
  });
}

function tallyDecision(tally: AutoDecisionTally | undefined, decision: AutoPermissionDecision) {
  const next = { ...(tally ?? { allow: 0, allowOnce: 0, deny: 0 }) };
  if (decision.decision === 'allow') next.allow += 1;
  else if (decision.decision === 'allow_once') next.allowOnce += 1;
  else next.deny += 1;
  return next;
}

/** Counts the live decisions newer than what `counts` already holds (O(1) per decision). */
export function countAutoDecisions(
  counts: AutoDecisionCountState | undefined,
  incoming: readonly { seq: number; decision: AutoPermissionDecision }[],
): AutoDecisionCountState {
  let throughSeq = counts?.throughSeq ?? 0;
  let byTurn = counts?.byTurn ?? {};
  let copied = false;
  for (const { seq, decision } of incoming) {
    if (seq <= throughSeq) continue;
    if (!copied) {
      byTurn = { ...byTurn };
      copied = true;
    }
    byTurn[decision.turnId] = tallyDecision(byTurn[decision.turnId], decision);
    throughSeq = seq;
  }
  return copied ? { throughSeq, byTurn } : (counts ?? { throughSeq, byTurn });
}

type QueuedAutoDecision = { seq: number; decision: AutoPermissionDecision };

// Live Auto decisions waiting for the next frame (issue #863). Main records about 17 per second
// during a long Team run; folding each frame's worth into one store update keeps the Timeline from
// re-rendering once per decision. The fallback timer still delivers them while the window is
// hidden and animation frames are paused.
const pendingAutoDecisions = new Map<string, QueuedAutoDecision[]>();
let pendingAutoDecisionApply: ((fn: (state: AppState) => Partial<AppState>) => void) | null = null;
let pendingAutoDecisionFrame: number | null = null;
let pendingAutoDecisionTimer: ReturnType<typeof setTimeout> | null = null;

function flushAutoDecisions(): void {
  if (pendingAutoDecisionFrame !== null && typeof cancelAnimationFrame === 'function')
    cancelAnimationFrame(pendingAutoDecisionFrame);
  if (pendingAutoDecisionTimer !== null) clearTimeout(pendingAutoDecisionTimer);
  pendingAutoDecisionFrame = null;
  pendingAutoDecisionTimer = null;
  const apply = pendingAutoDecisionApply;
  const batches = [...pendingAutoDecisions];
  pendingAutoDecisions.clear();
  if (apply === null || batches.length === 0) return;
  apply((state) => {
    const autoDecisionsByTask = { ...state.autoDecisionsByTask };
    const autoDecisionCountsByTask = { ...state.autoDecisionCountsByTask };
    for (const [taskId, queued] of batches) {
      // Rows and counts take only decisions newer than what the Task already holds: a snapshot
      // applied while this batch waited already restored everything up to its lastSeq, and adding
      // those older rows again would push the newest ones out of the kept window.
      const boundary = autoDecisionCountsByTask[taskId]?.throughSeq ?? 0;
      const fresh = queued.filter(({ seq }) => seq > boundary);
      if (fresh.length === 0) continue;
      autoDecisionsByTask[taskId] = appendAutoDecisions(
        autoDecisionsByTask[taskId] ?? [],
        fresh.map(({ decision }) => decision),
      );
      autoDecisionCountsByTask[taskId] = countAutoDecisions(
        autoDecisionCountsByTask[taskId],
        fresh,
      );
    }
    return { autoDecisionsByTask, autoDecisionCountsByTask };
  });
}

/** Drops a Task's queued decisions that a snapshot up to `lastSeq` already holds (issue #863). */
function discardQueuedAutoDecisionsThrough(taskId: string, lastSeq: number): void {
  const queued = pendingAutoDecisions.get(taskId);
  if (queued === undefined) return;
  const newer = queued.filter(({ seq }) => seq > lastSeq);
  if (newer.length === 0) pendingAutoDecisions.delete(taskId);
  else pendingAutoDecisions.set(taskId, newer);
}

function queueAutoDecision(
  taskId: string,
  seq: number,
  decision: AutoPermissionDecision,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
): void {
  const entry = { seq, decision };
  const queued = pendingAutoDecisions.get(taskId);
  if (queued === undefined) pendingAutoDecisions.set(taskId, [entry]);
  else queued.push(entry);
  pendingAutoDecisionApply = apply;
  if (pendingAutoDecisionTimer !== null) return;
  pendingAutoDecisionTimer = setTimeout(flushAutoDecisions, 100);
  if (typeof requestAnimationFrame === 'function')
    pendingAutoDecisionFrame = requestAnimationFrame(flushAutoDecisions);
}

function taskTurnEventUpdate(
  state: AppState,
  taskId: string,
  event: TaskTurnEvent,
  receivedAt: number,
): Pick<AppState, 'turnByTask' | 'queuedByTask'> {
  const current = { turn: state.turnByTask[taskId], queued: state.queuedByTask[taskId] ?? [] };
  const next = applyTaskTurnEvent(current, event, receivedAt);
  return {
    turnByTask:
      next.turn === current.turn ? state.turnByTask : { ...state.turnByTask, [taskId]: next.turn },
    queuedByTask:
      next.queued === current.queued
        ? state.queuedByTask
        : { ...state.queuedByTask, [taskId]: next.queued },
  };
}

/** Announce changes in observed process state, not requests or historical command cards. */
function commandProgressUpdate(
  state: AppState,
  event: Extract<TurnEvent, { type: 'command.started' | 'command.completed' }>,
): Pick<AppState, 'commandsByTask'> & Partial<Pick<AppState, 'stageAnnouncement'>> {
  const { taskId, turnId, command } = event;
  const previous = state.commandsByTask[taskId] ?? [];
  const commands = upsertCommand(previous, command);
  const turn = state.turnByTask[taskId];
  const update = { commandsByTask: { ...state.commandsByTask, [taskId]: commands } };
  if (state.selectedTaskId !== taskId || turn?.turnId !== turnId || turn.status !== 'running')
    return update;
  const stageAnnouncement = runningAnnouncement(turn, commands);
  return runningAnnouncement(turn, previous) === stageAnnouncement
    ? update
    : { ...update, stageAnnouncement };
}

/** The invoke result and the port event may arrive in either order. Only the
 * first one that actually removes this Turn's last card can resume its stage. */
function closeApprovalCard(
  state: AppState,
  taskId: string,
  turnId: string,
  approvalId: string,
): Partial<AppState> {
  const approvals = state.approvalsByTask[taskId] ?? [];
  const pending = approvals.filter((card) => card.id !== approvalId || card.turnId !== turnId);
  const update = { approvalsByTask: { ...state.approvalsByTask, [taskId]: pending } };
  const turn = state.turnByTask[taskId];
  if (
    pending.length === approvals.length ||
    pending.some((card) => card.turnId === turnId) ||
    turn?.turnId !== turnId ||
    turn.stage !== 'waiting_approval' ||
    (turn.status !== 'running' && turn.status !== 'canceling')
  )
    return update;
  const resumed = { ...turn, stage: 'executing' as const };
  if (turn.progress?.phase === 'operation' && turn.progress.state === 'requested') {
    resumed.progress = { round: turn.progress.round, phase: 'idle' };
  }
  return {
    ...update,
    turnByTask: { ...state.turnByTask, [taskId]: resumed },
    ...(state.selectedTaskId === taskId &&
      turn.status === 'running' && {
        stageAnnouncement: runningAnnouncement(resumed, state.commandsByTask[taskId]),
      }),
  };
}

const latestTurnIdByTask = new Map<string, string>();

export function handleTurnEvent(
  taskId: string,
  ev: TurnEvent,
  apply: (fn: (state: AppState) => Partial<AppState>) => void,
) {
  if (ev.taskId !== taskId) return;
  apply((state) => ({ lastSeqByTask: { ...state.lastSeqByTask, [taskId]: ev.seq } }));

  switch (ev.type) {
    case 'turn.accepted': {
      // Reasoning is not persisted, so this buffer is the only thing keeping old turns' text alive.
      // Pruned on each new turn rather than on every append: it must not grow for the lifetime of the
      // window, but the current turn's text has to survive the turn it belongs to.
      // The buffer is window-wide, so "keep the current turn" means the newest turn of every Task:
      // another Task's running turn must keep its text (issue #1593).
      latestTurnIdByTask.set(taskId, ev.turnId);
      pruneReasoning([...latestTurnIdByTask.values()]);
      apply((state) => {
        const existing = state.messagesByTask[taskId] ?? [];
        const pendingId = state.pendingOptimisticIdByTask[taskId];
        const withoutOptimistic = pendingId ? existing.filter((m) => m.id !== pendingId) : existing;
        const awaiting = new Set(state.awaitingTurnIdsByTask[taskId]);
        awaiting.delete(ev.turnId);
        return {
          awaitingTurnIdsByTask: { ...state.awaitingTurnIdsByTask, [taskId]: awaiting },
          contextInput:
            state.contextInput?.taskId !== taskId
              ? state.contextInput
              : (state.contextInput.accepted && state.contextInput.accepted !== ev.turnId) ||
                  (state.contextInput.result && state.contextInput.result !== ev.turnId)
                ? null
                : { ...state.contextInput, accepted: ev.turnId },
          messagesByTask: {
            ...state.messagesByTask,
            [taskId]: withoutOptimistic.some((m) => m.id === ev.userMessage.id)
              ? withoutOptimistic
              : [...withoutOptimistic, ev.userMessage],
          },
          pendingOptimisticIdByTask: { ...state.pendingOptimisticIdByTask, [taskId]: undefined },
          sendingByTask: { ...state.sendingByTask, [taskId]: false },
          attachmentAcceptanceRevisionByTask:
            ev.userMessage.attachments.length === 0
              ? state.attachmentAcceptanceRevisionByTask
              : {
                  ...state.attachmentAcceptanceRevisionByTask,
                  [taskId]: (state.attachmentAcceptanceRevisionByTask[taskId] ?? 0) + 1,
                },
          draftAttachmentsByTask: {
            ...state.draftAttachmentsByTask,
            [taskId]: removeAcceptedAttachmentDrafts(
              state.draftAttachmentsByTask[taskId] ?? [],
              ev.userMessage.attachments,
            ),
          },
          ...taskTurnEventUpdate(state, taskId, ev, Date.now()),
          ...(state.selectedTaskId === taskId && { stageAnnouncement: 'Runtime起動待ち' }),
        };
      });
      break;
    }
    case 'turn.progress':
    case 'stage.changed': {
      apply((state) => {
        const turn = state.turnByTask[taskId];
        if (!turn || turn.turnId !== ev.turnId) return {};
        const next = taskTurnEventUpdate(state, taskId, ev, Date.now());
        const projected = next.turnByTask[taskId];
        if (!projected || projected === turn) return {};
        return {
          ...next,
          ...(state.selectedTaskId === taskId &&
            turn.status === 'running' && {
              stageAnnouncement: runningAnnouncement(projected, state.commandsByTask[taskId]),
            }),
        };
      });
      break;
    }
    case 'approval.requested': {
      apply((state) => ({
        approvalsByTask: {
          ...state.approvalsByTask,
          [taskId]: [
            ...(state.approvalsByTask[taskId] ?? []).filter(({ id }) => id !== ev.approvalId),
            ev.approval,
          ],
        },
        ...taskTurnEventUpdate(state, taskId, ev, Date.now()),
        ...(state.selectedTaskId === taskId &&
          state.turnByTask[taskId]?.turnId === ev.turnId &&
          state.turnByTask[taskId]?.status === 'running' && {
            stageAnnouncement: STAGE_LABEL.waiting_approval,
          }),
      }));
      break;
    }
    case 'approval.resolved':
    case 'approval.canceled':
    case 'approval.stale':
    case 'approval.expired': {
      apply((state) => {
        return {
          ...closeApprovalCard(state, taskId, ev.turnId, ev.approvalId),
          // A withdrawn card also belongs in history; it was left unanswered, not run.
          approvalHistoryByTask:
            ev.type === 'approval.resolved' || ev.type === 'approval.canceled'
              ? {
                  ...state.approvalHistoryByTask,
                  [taskId]: upsertApprovalHistory(
                    state.approvalHistoryByTask[taskId] ?? [],
                    ev.approval,
                  ),
                }
              : state.approvalHistoryByTask,
        };
      });
      break;
    }
    case 'command.started':
    case 'command.completed': {
      if (ev.command.taskId !== taskId || ev.command.turnId !== ev.turnId) break;
      apply((state) => ({
        ...extendDisplayOrder(state, ev),
        ...commandProgressUpdate(state, ev),
      }));
      break;
    }
    case 'command.output': {
      apply((state) => ({
        commandsByTask: {
          ...state.commandsByTask,
          [taskId]: (state.commandsByTask[taskId] ?? []).map((card) =>
            card.command.id === ev.commandId && card.command.turnId === ev.turnId
              ? {
                  ...card,
                  tail: appendCommandOutput(card.tail, {
                    seq: ev.outputSeq,
                    stream: ev.stream,
                    text: ev.text,
                    byteLength: ev.byteLength,
                  }),
                }
              : card,
          ),
        },
      }));
      break;
    }
    case 'permission.auto_decided': {
      queueAutoDecision(taskId, ev.seq, ev.autoDecision, apply);
      break;
    }
    case 'message.delta': {
      apply((state) => ({
        ...taskTurnEventUpdate(state, taskId, ev, Date.now()),
        ...(state.turnByTask[taskId]?.turnId === ev.turnId ? extendDisplayOrder(state, ev) : {}),
      }));
      break;
    }
    case 'turn.tools_disabled': {
      apply((state) => ({
        toolsDisabledTurnIdsByTask: {
          ...state.toolsDisabledTurnIdsByTask,
          [taskId]: [
            ev.turnId,
            ...(state.toolsDisabledTurnIdsByTask[taskId] ?? []).filter((id) => id !== ev.turnId),
          ].slice(0, 4096),
        },
      }));
      break;
    }
    case 'skill.activated': {
      apply((state) => ({
        activatedSkillsByTask: {
          ...state.activatedSkillsByTask,
          [taskId]: [
            ...(state.activatedSkillsByTask[taskId] ?? []).filter(
              ({ turnId, ref }) =>
                !(
                  turnId === ev.turnId &&
                  ref.source === ev.ref.source &&
                  ref.skillId === ev.ref.skillId &&
                  ref.digest === ev.ref.digest
                ),
            ),
            { turnId: ev.turnId, ref: ev.ref, name: ev.name },
          ],
        },
      }));
      break;
    }
    case 'turn.completed': {
      apply((state) => {
        const turnFailureUpdate =
          ev.state === 'failed'
            ? {
                latestFailedTurnIdByTask: {
                  ...state.latestFailedTurnIdByTask,
                  [taskId]: ev.turnId,
                },
                ...(ev.failureReason === undefined
                  ? {}
                  : {
                      turnFailuresByTask: {
                        ...state.turnFailuresByTask,
                        [taskId]: {
                          ...state.turnFailuresByTask[taskId],
                          [ev.turnId]: ev.failureReason,
                        },
                      },
                    }),
              }
            : {};
        const turn = state.turnByTask[taskId];
        const existing = state.messagesByTask[taskId] ?? [];
        const current = turn?.turnId === ev.turnId;
        const terminals = new Map(state.terminalTurnsByTask[taskId]);
        const prior = terminals.get(ev.turnId);
        const answer = ev.message;
        // Replay can finish a row read by messages() after the snapshot cut.
        // Do not replace the active turn when reconciling such a historical row.
        const row = current ? answer : existing.find((m) => m.id === answer?.id);
        const confirmed =
          ev.state === 'completed' &&
          answer &&
          row &&
          (!current || !turn.streamingMessageId || turn.streamingMessageId === answer.id) &&
          state.latestFailedTurnIdByTask[taskId] !== ev.turnId &&
          answer.author === 'assistant' &&
          answer.taskId === taskId &&
          answer.turnId === ev.turnId &&
          row.author === 'assistant' &&
          row.taskId === taskId &&
          row.turnId === ev.turnId &&
          row.content === answer.content &&
          row.workContent === answer.workContent &&
          (prior === undefined ||
            (prior &&
              prior.id === answer.id &&
              prior.content === answer.content &&
              prior.workContent === answer.workContent));
        terminals.set(ev.turnId, confirmed ? row : null);
        const orders = state.displayOrdersByTask[taskId];
        const original = orders?.get(ev.turnId);
        let resolved = original;
        if (
          confirmed &&
          current &&
          answer &&
          turn.streamingMessageId === answer.id &&
          original &&
          original.taskId === taskId &&
          original.turnId === ev.turnId &&
          original.throughSeq < ev.seq &&
          !original.conclusion &&
          original.parts.some((p) => p.kind === 'command')
        ) {
          const matcher = displayConclusionMatcher(
            answer.id,
            answer.workContent ?? '',
            answer.content,
          );
          matcher.append(turn.streamingContent);
          resolved = matcher.finish(original);
        }
        if (
          ev.state === 'canceled' &&
          current &&
          prior === undefined &&
          original &&
          answer &&
          (turn.streamingMessageId === answer.id ||
            (turn.streamingMessageId === null && !turn.streamingContent))
        ) {
          const matcher = cancellationMatcher(answer.id, answer.content);
          matcher.append(turn.streamingContent);
          resolved = matcher.finish(original, ev);
        }
        const terminalUpdate = {
          ...(resolved && resolved !== original
            ? {
                displayOrdersByTask: {
                  ...state.displayOrdersByTask,
                  [taskId]: new Map(orders).set(ev.turnId, resolved),
                },
              }
            : {}),
          ...turnFailureUpdate,
          ...(ev.state === 'canceled' || ev.state === 'failed' || ev.state === 'interrupted'
            ? {
                turnOutcomesByTask: {
                  ...state.turnOutcomesByTask,
                  [taskId]: new Map(state.turnOutcomesByTask[taskId]).set(ev.turnId, ev.state),
                },
              }
            : {}),
          terminalTurnsByTask: { ...state.terminalTurnsByTask, [taskId]: terminals },
        };
        if (!turn || !current) return terminalUpdate;
        let nextMessages = existing;
        if (ev.message) {
          const finalMessage = ev.message;
          nextMessages = existing.some((m) => m.id === finalMessage.id)
            ? existing.map((m) => (m.id === finalMessage.id ? finalMessage : m))
            : [...existing, finalMessage];
        } else if (turn.streamingContent.trim().length > 0) {
          const partial: ChatMessage = {
            id: turn.streamingMessageId ?? `partial-${ev.turnId}`,
            taskId,
            turnId: ev.turnId,
            author: 'assistant',
            content: turn.streamingContent,
            attachments: [],
            createdAt: new Date().toISOString(),
          };
          nextMessages = [...existing.filter((m) => m.id !== partial.id), partial];
        }
        return {
          ...terminalUpdate,
          persistentTurnByTask: { ...state.persistentTurnByTask, [taskId]: undefined },
          messagesByTask: { ...state.messagesByTask, [taskId]: nextMessages },
          ...taskTurnEventUpdate(state, taskId, ev, Date.now()),
          turnDiffByTask: {
            ...state.turnDiffByTask,
            [taskId]: { turnId: ev.turnId, entries: ev.diff },
          },
          ...(ev.state !== 'completed' &&
          state.contextInput?.taskId === taskId &&
          state.contextInput.accepted === ev.turnId
            ? { contextInput: null }
            : {}),
          ...(state.selectedTaskId === taskId && { stageAnnouncement: finalStateLabel(ev.state) }),
          ...(ev.state === 'interrupted'
            ? {
                interruptedTurnIdsByTask: {
                  ...state.interruptedTurnIdsByTask,
                  [taskId]: [
                    ...(state.interruptedTurnIdsByTask[taskId] ?? []).filter(
                      (turnId) => turnId !== ev.turnId,
                    ),
                    ev.turnId,
                  ],
                },
              }
            : {}),
          // A stopped Turn's withdrawn cards stay unmarked (issue #1285): the stop says why.
          ...(ev.state === 'canceled'
            ? {
                canceledTurnIdsByTask: {
                  ...state.canceledTurnIdsByTask,
                  [taskId]: [
                    ...(state.canceledTurnIdsByTask[taskId] ?? []).filter(
                      (turnId) => turnId !== ev.turnId,
                    ),
                    ev.turnId,
                  ],
                },
              }
            : {}),
          // Smallest-surface exposure of "which model actually ran" (FR clarity ask): the model
          // chip's tooltip reads this after a Claude turn completes with a resolved model id.
          ...(ev.resolvedModel !== undefined
            ? { runtime: { ...state.runtime, resolvedModel: ev.resolvedModel } }
            : {}),
        };
      });
      break;
    }
    case 'queue.changed': {
      apply((state) => taskTurnEventUpdate(state, taskId, ev, Date.now()));
      break;
    }
    case 'context.usage': {
      apply((state) => ({
        contextUsageByTask: { ...state.contextUsageByTask, [taskId]: ev.usage },
      }));
      break;
    }
    case 'file.saved': {
      // The user's own save (issue #43). Deliberately NOT merged into fileChangesByTask: that list is
      // what the Runtime did. Nothing in the store needs the path today — the case exists so the
      // event is handled rather than silently dropped, and so a
      // future audit view has an obvious place to hook in.
      break;
    }
    case 'files.changed': {
      apply((state) => {
        const existing = state.fileChangesByTask[taskId] ?? [];
        // Replay-safe like image.generated: this event is persisted, so re-subscribing delivers it
        // again. There is no content digest to key on here, so the guard is the event's own seq —
        // the same seq arriving twice is a replay, never two separate edits.
        if (existing.some((entry) => entry.seq === ev.seq)) return {};
        return {
          fileChangesByTask: {
            ...state.fileChangesByTask,
            [taskId]: [...existing, { seq: ev.seq, turnId: ev.turnId, changes: ev.changes }],
          },
        };
      });
      break;
    }
    case 'image.generated': {
      apply((state) => {
        const existing = state.imagesByTask[taskId] ?? [];
        // Replay-safe: this event is persisted, so re-subscribing delivers it again. The id is a
        // content digest, so de-duplicating on it also collapses the same image generated twice.
        if (existing.some((image) => image.id === ev.image.id)) return {};
        return { imagesByTask: { ...state.imagesByTask, [taskId]: [...existing, ev.image] } };
      });
      break;
    }
    default:
      break;
  }
}

export type GraphVersionsState = 'loading' | 'loaded' | 'unavailable';
export type GraphVersionRef = Readonly<{
  id: string;
  revision: number;
  renderRevision: number;
  title: string;
  kind: 'architecture' | 'workflow';
}>;

/** Newest render first, one entry per (graph, renderRevision); the incoming set wins on ties. */
function mergeGraphVersions(
  existing: readonly GraphVersionRef[],
  incoming: readonly GraphVersionRef[],
): GraphVersionRef[] {
  const byKey = new Map<string, GraphVersionRef>();
  for (const version of [...existing, ...incoming])
    byKey.set(`${version.id}:${version.renderRevision}`, version);
  return [...byKey.values()].sort((left, right) => right.renderRevision - left.renderRevision);
}

function reusableTaskForCreation(state: AppState, projectId: string | null): TaskSummary | null {
  return findReusableUnstartedTask(
    state.tasks,
    projectId,
    state.selectedTaskId,
    (id) => state.sendingByTask[id] === true || state.pendingOptimisticIdByTask[id] !== undefined,
  );
}

export function showUnassignedTaskWorkspaceNote(state: AppState): boolean {
  const reusable = reusableTaskForCreation(state, null);
  return (
    reusable === null ||
    !hasEffectiveWorkspaceRoot(
      state.workspaceByTask[reusable.id],
      reusable.workspacePath,
      undefined,
    )
  );
}

type RuntimeSelectionField = 'kind' | 'model' | 'effort' | 'codexEffort';

/** Counts the changes of each runtime selection, so only the latest one is rolled back. */
const runtimeSelectionGeneration: Record<RuntimeSelectionField, number> = {
  kind: 0,
  model: 0,
  effort: 0,
  codexEffort: 0,
};

/**
 * The runtime after a failed selection change. Something else (such as the resolved model of a
 * finished Turn) may have updated the runtime while the change was pending; that is kept and only
 * the failed selection goes back, unless a later change or a reload already replaced it.
 */
function rollbackRuntimeSelection<Field extends RuntimeSelectionField>(
  current: RuntimeState,
  optimistic: RuntimeState,
  previous: RuntimeState,
  field: Field,
  generation: number,
): RuntimeState {
  if (current === optimistic) return previous;
  if (runtimeSelectionGeneration[field] !== generation || current[field] !== optimistic[field])
    return current;
  return { ...current, [field]: previous[field] };
}

export const useAppStore = create<AppState>((set, get) => {
  let runtimeRefresh: Promise<void> | null = null;
  let runtimeDetectionGeneration = 0;
  let runtimeRead = 0;
  function invalidatePersistent() {
    runtimeRead++;
    if (get().persistentToken)
      get().showToast('持続モードの指定を解除しました。次の送信に使う場合は再選択してください。');
    set({ persistentToken: null, runtime: { ...get().runtime, persistentOffer: undefined } });
  }
  const apply = (fn: (state: AppState) => Partial<AppState>) => set(fn);
  // A Task can move away and back to the same Project with the same cached value.
  // Stamp Workspace reads and picker results against the changes made in between.
  const workspaceRevisions = new Map<string, number>();
  const advanceWorkspaceRevision = (taskId: string) => {
    workspaceRevisions.set(taskId, (workspaceRevisions.get(taskId) ?? 0) + 1);
  };
  const captureWorkspaceRevision = (taskId: string) => {
    const revision = workspaceRevisions.get(taskId);
    return () => workspaceRevisions.get(taskId) === revision;
  };
  const refreshTaskWorkspace = (taskId: string) =>
    loadWorkspace(taskId, apply, get, captureWorkspaceRevision(taskId));
  const rejectProjectChange = (taskId: string) => {
    set((state) => ({
      tasks: state.tasks.map((task) =>
        task.id === taskId ? { ...task, hasConversation: true } : task,
      ),
      ...(state.selectedTaskId === taskId && {
        error: 'タスクの状態が変わったため、プロジェクトを変更できません。もう一度選んでください。',
      }),
    }));
    return null;
  };
  // Snapshot of "the user is still looking at this Task". A late result or error from a Team
  // operation is dropped once the user has switched away (A -> B -> A included).
  const captureTaskView = (taskId: string) => {
    const generation = taskSwitchGeneration;
    return () => taskSwitchGeneration === generation && get().selectedTaskId === taskId;
  };
  const beginTeamOperation = (taskId: string) => {
    if (get().teamBusyByTask[taskId]) return false;
    set((state) => ({
      teamBusyByTask: { ...state.teamBusyByTask, [taskId]: true },
      teamBusy: state.selectedTaskId === taskId ? true : state.teamBusy,
    }));
    return true;
  };
  const finishTeamOperation = (taskId: string) => {
    set((state) => {
      const teamBusyByTask = { ...state.teamBusyByTask, [taskId]: false };
      return {
        teamBusyByTask,
        teamBusy: state.selectedTaskId !== null && !!teamBusyByTask[state.selectedTaskId],
      };
    });
  };

  const teamStops = new Map<string, Promise<void>>();
  /** 停止はほかの操作に塞がれない。同じ停止をもう一度頼まれたら、進んでいる方の終わりを返す。 */
  const runTeamStop = (key: string, stop: () => Promise<void>): Promise<void> => {
    const underway = teamStops.get(key);
    if (underway !== undefined) return underway;
    set((state) => ({ teamStopping: { ...state.teamStopping, [key]: true } }));
    const stopped = stop().finally(() => {
      teamStops.delete(key);
      set((state) => {
        const { [key]: _done, ...teamStopping } = state.teamStopping;
        return { teamStopping };
      });
    });
    teamStops.set(key, stopped);
    return stopped;
  };

  // Opens the Team subscription for `taskId`. Called on Task selection and again when the Team
  // view is opened after a failed subscription, so a dead stream is not left behind a live-looking
  // Team (issue #754).
  const subscribeToTeam = (taskId: string, isCurrentSelection: () => boolean) => {
    // Never leave an earlier stream attached: two live streams would double every event.
    if (currentTeamUnsubscribe) {
      currentTeamUnsubscribe();
      currentTeamUnsubscribe = null;
    }
    // A disposed stream must stay silent even for reads it started before it was disposed.
    let disposed = false;
    const live = () => !disposed && isCurrentSelection();
    let lastTeamEventSeq = 0;
    let receivedSnapshot = false;
    // The detail this stream last built, which the next patch is made against (issue #863). Null
    // when it is unknown: before the snapshot, or after a gap was filled by a separate read.
    let streamDetail: TeamDetail | null = null;
    let resynchronizing = false;
    // A patch that does not fit what this stream holds can only be repaired by a new snapshot.
    const resynchronize = () => {
      if (resynchronizing) return;
      resynchronizing = true;
      queueMicrotask(() => {
        if (live()) subscribeToTeam(taskId, isCurrentSelection);
      });
    };
    const unsubscribe = window.sprintCoder!.teams.subscribe(
      taskId,
      (event) => {
        if (!live() || resynchronizing) return;
        if (event.type === 'snapshot') {
          receivedSnapshot = true;
          lastTeamEventSeq = event.seq;
          streamDetail = event.detail;
          set((state) => ({
            teamByTask: { ...state.teamByTask, [taskId]: event.detail },
            teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
          }));
          return;
        }
        if (!receivedSnapshot || event.seq <= lastTeamEventSeq) return;
        if (event.seq !== lastTeamEventSeq + 1) {
          lastTeamEventSeq = event.seq;
          streamDetail = null;
          const requestedSeq = event.seq;
          void window
            .sprintCoder!.teams.get(taskId)
            .then((fresh) => {
              if (live() && lastTeamEventSeq === requestedSeq)
                set((state) => ({
                  teamByTask: { ...state.teamByTask, [taskId]: fresh },
                  teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
                }));
            })
            .catch(() => {
              if (live() && lastTeamEventSeq === requestedSeq)
                set((state) => ({
                  teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: true },
                }));
            });
          return;
        }
        let detail: TeamDetail;
        if (event.type === 'updated') detail = event.detail;
        else {
          if (streamDetail === null || streamDetail.team.id !== event.teamId) {
            resynchronize();
            return;
          }
          try {
            // Unchanged Workers, messages and executions keep their identity, so only what
            // changed re-renders.
            detail = applyTeamDetailPatch(streamDetail, event.patch);
          } catch {
            resynchronize();
            return;
          }
        }
        streamDetail = detail;
        lastTeamEventSeq = event.seq;
        // A Team's first appearance no longer opens the Team view by itself: Team work opens on
        // the live stage (LiveStageHost), and the Team view stays one press away from there.
        set((state) => ({
          teamByTask: { ...state.teamByTask, [taskId]: detail },
          teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
        }));
      },
      () => {
        if (live())
          set((state) => ({
            teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: true },
          }));
      },
    );

    currentTeamUnsubscribe = () => {
      disposed = true;
      unsubscribe();
    };
  };

  const pendingAttachmentSelectionChanges = new Map<string, number>();
  const attachmentCapabilityRequests = new Map<string, symbol>();

  function skillSelectionBeforeSend(taskId: string): Promise<boolean> | undefined {
    if (
      get().skillSelectionByTask[taskId] !== undefined ||
      typeof window.sprintCoder?.skills?.getDraftSelection !== 'function'
    )
      return undefined;
    return get()
      .refreshSkillSelection(taskId)
      .then((ready) => {
        if (!ready && get().selectedTaskId === taskId)
          get().showToast('Skill の選択を読み込めませんでした。もう一度お試しください。');
        return ready && get().selectedTaskId === taskId;
      });
  }

  function beginAttachmentSelectionChange(taskId: string | null): () => Promise<void> {
    if (taskId === null) return async () => {};
    if (get().contextInput?.taskId === taskId) set({ contextInput: null });
    attachmentCapabilityRequests.delete(taskId);
    pendingAttachmentSelectionChanges.set(
      taskId,
      (pendingAttachmentSelectionChanges.get(taskId) ?? 0) + 1,
    );
    set((state) => ({
      modelSelectionPendingByTask: { ...state.modelSelectionPendingByTask, [taskId]: true },
      attachmentCapabilityByTask: { ...state.attachmentCapabilityByTask, [taskId]: undefined },
      attachmentRequestRevisionByTask: {
        ...state.attachmentRequestRevisionByTask,
        [taskId]: (state.attachmentRequestRevisionByTask[taskId] ?? 0) + 1,
      },
    }));
    return async () => {
      const remaining = (pendingAttachmentSelectionChanges.get(taskId) ?? 1) - 1;
      if (remaining > 0) {
        pendingAttachmentSelectionChanges.set(taskId, remaining);
        return;
      }
      pendingAttachmentSelectionChanges.delete(taskId);
      set((state) => ({
        modelSelectionPendingByTask: { ...state.modelSelectionPendingByTask, [taskId]: false },
      }));
      await get().refreshDraftAttachments(taskId);
    };
  }

  async function reconcileAttachmentMutation(
    taskId: string,
    mutationError?: string,
    drop?: { added: number; refreshCapability?: boolean | undefined },
  ): Promise<void> {
    set((state) => ({
      ...(drop === undefined
        ? { attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: false } }
        : {
            attachmentDropByTask: { ...state.attachmentDropByTask, [taskId]: undefined },
            attachmentDropRetryByTask: {
              ...state.attachmentDropRetryByTask,
              [taskId]: drop.refreshCapability,
            },
            attachmentAnnouncementByTask: {
              ...state.attachmentAnnouncementByTask,
              [taskId]: drop.added > 0 ? `画像を${drop.added}件追加しました` : undefined,
            },
          }),
      attachmentReconciliationByTask: {
        ...state.attachmentReconciliationByTask,
        // Mutations are single-flight until reconciliation finishes, so this monotonically
        // increasing boundary also identifies the mutation across superseding Task hydrations.
        [taskId]: {
          minimumRequestRevision: (state.attachmentRequestRevisionByTask[taskId] ?? 0) + 1,
          status: 'loading',
          ...(mutationError === undefined ? {} : { mutationError }),
        },
      },
      attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: mutationError },
    }));
    await get().refreshDraftAttachments(taskId, drop === undefined);
  }

  function stopAttempt(
    key: 'webSearchByTask' | 'supplementByTask',
    taskId: string,
    attempt: string,
  ) {
    const active = get()[key][taskId];
    if (!active || active.attempt !== attempt || active.stopping) return;
    set((s) => ({ [key]: { ...s[key], [taskId]: { ...active, stopping: true } } }));
    // Only the start promise confirms termination. During the draft write there is no IPC to cancel.
    if (!active.requested) return;
    const restore = () => {
      if (get()[key][taskId]?.attempt !== attempt) return;
      set((s) => ({
        [key]: { ...s[key], [taskId]: active },
        error: '停止を確認できません。もう一度停止してください。',
      }));
    };
    const api =
      key === 'webSearchByTask'
        ? window.sprintCoder?.webSearch
        : window.sprintCoder?.modelSupplement;
    if (!api?.cancel) return restore();
    void api.cancel({ taskId, attempt }).catch(restore);
  }

  return {
    sprintCoderAvailable: typeof window !== 'undefined' && !!window.sprintCoder,
    initialized: false,
    loadingTasks: false,
    loadingMessages: false,
    error: null,

    tasks: [],
    projects: [],
    projectLoadState:
      typeof window !== 'undefined' && typeof window.sprintCoder?.projects?.list === 'function'
        ? 'loading'
        : 'unavailable',
    projectLoadError: null,
    selectedTaskId: null,
    messagesByTask: {},
    turnByTask: {},
    queuedByTask: {},
    contextUsageByTask: {},
    contextInput: null,
    contextInputGeneration: 0,
    lastSeqByTask: {},
    sendingByTask: {},
    supplementByTask: {},
    stopSupplement(taskId, attempt) {
      stopAttempt('supplementByTask', taskId, attempt);
    },
    webSearchByTask: {},
    stopWebSearch(taskId, attempt) {
      stopAttempt('webSearchByTask', taskId, attempt);
    },
    draftByTask: {},
    sideChatOpen: false,
    sideChatDraftByTask: {},
    sideChatQuoteByTask: {},
    modelSelectionPendingByTask: {},
    sideChatViewByTask: {},
    draftRevisionByTask: {},
    goalDraftRecoveryRevisionByTask: {},
    draftAttachmentsByTask: {},
    attachmentCapabilityByTask: {},
    attachmentRequestRevisionByTask: {},
    attachmentAcceptanceRevisionByTask: {},
    attachmentBusyByTask: {},
    attachmentDropByTask: {},
    attachmentDropRetryByTask: {},
    // Image intake stays unavailable until Main delivers the initial activity snapshot.
    desktopControlDropActivity: undefined,
    attachmentReconciliationByTask: {},
    attachmentErrorByTask: {},
    attachmentAnnouncementByTask: {},
    skillCatalog: [],
    skillCatalogRevision: null,
    skillCatalogTaskId: null,
    skillSelectionByTask: {},
    skillSelectionRevisionByTask: {},
    skillSelectionLoadingByTask: {},
    toolsDisabledTurnIdsByTask: {},
    activatedSkillsByTask: {},
    workspaceByTask: {},
    permissionByTask: {},
    permissionChangeByTask: {},
    approvalsByTask: {},
    approvalHistoryByTask: {},
    autoDecisionsByTask: {},
    autoDecisionCountsByTask: {},
    awaitingTurnIdsByTask: {},
    displayOrdersByTask: {},
    terminalTurnsByTask: {},
    commandsByTask: {},
    turnDiffByTask: {},
    interruptedTurnIdsByTask: {},
    canceledTurnIdsByTask: {},
    turnFailuresByTask: {},
    turnOutcomesByTask: {},
    latestFailedTurnIdByTask: {},
    imagesByTask: {},
    fileChangesByTask: {},
    liveEditTaskId: null,
    resolvingApprovalIds: {},
    pendingOptimisticIdByTask: {},
    teamByTask: {},
    teamViewOpen: false,
    teamLoadFailedByTask: {},
    graphOpenRequest: null,
    graphVersionsByTask: {},
    graphVersionsStateByTask: {},
    teamBusy: false,
    teamBusyByTask: {},
    teamStopping: {},
    projectSwitchingByTask: {},
    runtime: {
      kind: 'mock',
      codexAvailable: false,
      codexReadiness: 'unavailable',
      claudeAvailable: false,
      claudeReadiness: 'unavailable',
      grokAvailable: false,
      grokReadiness: 'unavailable',
      codexCli: null,
      claudeCli: null,
      grokCli: null,
      model: 'auto',
      models: [{ id: 'auto', displayName: 'Auto', description: 'Codexの既定モデルを使用' }],
      effort: 'medium',
      codexEffort: '',
    },
    runtimeDetectionStatus: 'checking',
    modelPicker: { taskId: null, enabled: null, selection: null },
    previewFields: new Map(),
    prunePreviewFields(revisions) {
      const current = get().previewFields;
      const next = new Map(current);
      for (const [id, entry] of current) {
        if (entry.revision !== revisions.get(id)) next.delete(id);
      }
      if (next.size !== current.size) set({ previewFields: next });
    },
    setPreviewFields(connectionId, revision, modelId, fields) {
      const next = new Map(get().previewFields);
      const old = next.get(connectionId);
      const models = new Map(old?.revision === revision ? old.models : undefined);
      if (Object.values(fields).some(Boolean)) models.set(modelId, fields);
      else models.delete(modelId);
      if (models.size) next.set(connectionId, { revision, models });
      else next.delete(connectionId);
      set({ previewFields: next });
    },
    reasoningSeenByTurn: {},
    recovery: null,
    appVersion: null,
    commandSandbox: null,
    recoveryAcknowledged: false,
    settingsWorkspaceV2: true,
    projectMultiFolderUx: true,
    runtimeStatus: null,
    persistentTurnByTask: {},
    quietTurnByTask: {},
    receiveRuntimeStatus(runtimeStatus) {
      const { taskId, turnId, quietSinceMs } = runtimeStatus;
      set((state) => ({
        runtimeStatus,
        ...(runtimeStatus.persistentAccepted &&
        runtimeStatus.kind === 'codex' &&
        runtimeStatus.state === 'running' &&
        taskId &&
        turnId
          ? { persistentTurnByTask: { ...state.persistentTurnByTask, [taskId]: turnId } }
          : {}),
        ...(quietSinceMs !== undefined && taskId && turnId
          ? {
              quietTurnByTask: {
                ...state.quietTurnByTask,
                [taskId]: quietSinceMs === null ? undefined : { turnId, sinceMs: quietSinceMs },
              },
            }
          : {}),
      }));
    },
    persistentToken: null,
    setPersistent(enabled) {
      const { runtime, selectedTaskId } = get();
      const offer = runtime.persistentOffer;
      set({
        persistentToken:
          enabled &&
          offer &&
          offer.taskId === selectedTaskId &&
          runtime.kind === 'codex' &&
          runtime.model === 'gpt-6.3-astra' &&
          runtime.codexReadiness === 'ready'
            ? offer.token
            : null,
      });
    },
    updateHealth: null,
    stageAnnouncement: '',
    toast: null,

    async init() {
      if (!window.sprintCoder) {
        set({ sprintCoderAvailable: false, initialized: true, runtimeDetectionStatus: 'failed' });
        return;
      }
      set({ sprintCoderAvailable: true, loadingTasks: true, error: null });
      void get().refreshProjects();
      void get().loadRuntime();
      // Model-generated titles finish after the first response. Keep one window-wide subscription
      // so the sidebar updates without waiting for a Task switch or a full list reload.
      if (taskUpdateUnsubscribe !== null) {
        taskUpdateUnsubscribe();
        taskUpdateUnsubscribe = null;
      }
      if (typeof window.sprintCoder.tasks.subscribe === 'function')
        taskUpdateUnsubscribe = window.sprintCoder.tasks.subscribe((updatedTask) => {
          set((state) => ({
            tasks: state.tasks.map((task) => (task.id === updatedTask.id ? updatedTask : task)),
          }));
        });
      // Reasoning is a transient push stream, subscribed once for the window's lifetime (issue #17).
      // The batch carries its own turnId, so there is nothing per-task to re-subscribe.
      contextInputUnsubscribe?.();
      contextInputUnsubscribe = window.sprintCoder.contextInput?.subscribe((event) => {
        set((state) =>
          event.generation < state.contextInputGeneration
            ? {}
            : {
                contextInputGeneration: event.generation,
                contextInput: receiveContextInput(state.contextInput, event),
              },
        );
      });
      if (reasoningUnsubscribe !== null) {
        reasoningUnsubscribe();
        reasoningUnsubscribe = null;
      }
      if (typeof window.sprintCoder.reasoning?.subscribe === 'function')
        reasoningUnsubscribe = window.sprintCoder.reasoning.subscribe(
          ({ turnId, text, truncated }) => {
            appendReasoning(turnId, text, truncated);
            set((state) => {
              const previous = state.reasoningSeenByTurn[turnId];
              const seen = previous?.seen === true || text !== '';
              const nextTruncated = previous?.truncated === true || truncated;
              // Returns the same state when nothing changed, so the high-frequency case costs no
              // re-render at all — the text lives outside the store precisely so this can be cheap.
              if (previous?.seen === seen && previous?.truncated === nextTruncated) return {};
              return {
                reasoningSeenByTurn: {
                  ...state.reasoningSeenByTurn,
                  [turnId]: { seen, truncated: nextTruncated },
                },
              };
            });
          },
        );
      // Live file bodies (issue #39). Guarded the same way reasoning is: init() runs twice under
      // StrictMode's deliberate double-invocation, and a second listener would apply every frame
      // twice — harmless for a cumulative body, but it doubles the work at typing speed.
      if (fileEditUnsubscribe !== null) {
        fileEditUnsubscribe();
        fileEditUnsubscribe = null;
      }
      if (typeof window.sprintCoder.fileEdits?.subscribe === 'function')
        fileEditUnsubscribe = window.sprintCoder.fileEdits.subscribe((frame) => {
          // Frames of background Tasks are dropped: the buffer holds the selected Task only.
          if (!applyFileEditFrame(frame, get().selectedTaskId)) return;
          // One boolean in the store, so the panel can mount the live view without subscribing to
          // the body itself. The text stays in the module buffer for the same reason reasoning does.
          set((state) =>
            state.liveEditTaskId === frame.taskId ? {} : { liveEditTaskId: frame.taskId },
          );
        });
      // Startup recovery outcome and Runtime liveness both feed the SurfaceFooter (issue #9).
      // Both are best-effort: an older backend simply leaves the footer's quiet default in place.
      const applyUpdateHealth = (updateHealth: UpdateHealth): void => {
        const previous = get().updateHealth;
        set({ updateHealth });
        if (
          updateHealth.consecutiveFailures > 0 &&
          previous?.failedChecks !== updateHealth.failedChecks
        )
          get().showToast(
            updateHealth.consecutiveFailures >= 3
              ? '自動更新が3回以上連続で失敗しています。設定の「詳細」から手動更新・再試行・ログ確認を行えます。'
              : '自動更新に失敗しました。設定の「詳細」から再試行できます。',
          );
        else if (updateHealth.consecutiveFailures === 0 && (previous?.consecutiveFailures ?? 0) > 0)
          get().dismissToast();
      };
      if (typeof window.sprintCoder.app?.getInfo === 'function')
        void window.sprintCoder.app
          .getInfo()
          .then((info) => {
            set({
              ...(info.recovery === undefined ? {} : { recovery: info.recovery }),
              ...(typeof info.version === 'string' ? { appVersion: info.version } : {}),
              ...(info.commandSandbox === undefined ? {} : { commandSandbox: info.commandSandbox }),
              settingsWorkspaceV2: info.settingsWorkspaceV2 ?? true,
              projectMultiFolderUx: info.projectMultiFolderUx ?? true,
            });
            if (info.updateHealth !== undefined) applyUpdateHealth(info.updateHealth);
          })
          .catch(() => undefined);
      runtimeStatusUnsubscribe?.();
      runtimeStatusUnsubscribe = null;
      if (typeof window.sprintCoder.runtime?.subscribeStatus === 'function')
        runtimeStatusUnsubscribe = window.sprintCoder.runtime.subscribeStatus((runtimeStatus) =>
          get().receiveRuntimeStatus(runtimeStatus),
        );
      updateHealthUnsubscribe?.();
      updateHealthUnsubscribe = null;
      if (typeof window.sprintCoder.updates?.subscribeHealth === 'function')
        updateHealthUnsubscribe = window.sprintCoder.updates.subscribeHealth(applyUpdateHealth);
      try {
        const tasks = await window.sprintCoder.tasks.list();
        set({ tasks, loadingTasks: false, initialized: true });
        const firstSelectable = tasks.find((t) => !t.archived) ?? tasks[0];
        if (firstSelectable) {
          await get().selectTask(firstSelectable.id);
        }
      } catch (err) {
        set({ loadingTasks: false, initialized: true, error: describeError(err) });
      }
    },

    acknowledgeRecovery() {
      set({ recoveryAcknowledged: true });
    },

    // Every legacy runtime read/write below carries the selected Task id (UI slice U1b). Main
    // resolves that against the same per-Task canonical model selection the V2 picker writes
    // through `models.setSelection`, so the old chips and the new one cannot drift into two
    // different notions of "the model this Task uses" — a Task-less call would read and write the
    // global fallback instead. The id is taken from the store rather than added to each action's
    // signature so the callers that predate this (SettingsDialog, the Composer chips) get the
    // canonical behaviour without changing.
    async loadRuntime() {
      const taskId = get().selectedTaskId;
      const read = ++runtimeRead;
      const generation = runtimeDetectionGeneration;
      const current = () =>
        read === runtimeRead &&
        generation === runtimeDetectionGeneration &&
        get().selectedTaskId === taskId;
      try {
        const settings = window.sprintCoder?.settings;
        if (typeof settings?.getRuntime !== 'function')
          throw new Error('Runtime settings unavailable');
        const runtime = await settings.getRuntime(taskId ?? undefined);
        const { modelFallbackNotice, ...runtimeState } = runtime;
        if (modelFallbackNotice !== null) {
          const migrated = modelFallbackNotice.changes.reduce(
            (total, change) => total + change.migratedCount,
            0,
          );
          const reset = modelFallbackNotice.changes.reduce(
            (total, change) => total + change.resetCount,
            0,
          );
          get().showToast(
            `保存済みモデルを最新カタログに合わせて更新しました（置換 ${migrated}件、Autoへ戻した ${reset}件）。`,
          );
        }
        // A slow answer for a Task the user has already left would overwrite the newer one.
        if (current() && get().persistentToken)
          get().showToast('候補を更新したため持続モードの指定を解除しました。');
        if (current())
          set({
            persistentToken: null,
            runtime: runtimeState,
            ...(runtimeRefresh === null ? { runtimeDetectionStatus: 'ready' } : {}),
          });
        return true;
      } catch {
        // Non-fatal: keep the last-known (or default) runtime state.
        if (runtimeRefresh === null && current() && get().runtimeDetectionStatus === 'checking')
          set({ runtimeDetectionStatus: 'failed' });
        return false;
      }
    },

    refreshRuntimeDetection() {
      if (runtimeRefresh !== null) return runtimeRefresh;
      const settings = window.sprintCoder?.settings;
      if (typeof settings?.refreshRuntimeDetection !== 'function') return Promise.resolve();
      invalidatePersistent();
      runtimeRefresh = Promise.resolve().then(async () => {
        try {
          await settings.refreshRuntimeDetection();
          // Earlier reads may have taken their readiness snapshot before the CLIs were checked.
          runtimeDetectionGeneration += 1;
          if (!(await get().loadRuntime())) throw new Error('Runtime settings unavailable');
          set({ runtimeDetectionStatus: 'ready' });
        } catch (error) {
          set({ runtimeDetectionStatus: 'failed' });
          throw error;
        } finally {
          runtimeRefresh = null;
        }
      });
      set({ runtimeDetectionStatus: 'checking' });
      return runtimeRefresh;
    },

    /** Resolves the Model Picker flag and Main's canonical selection for `taskId`.
     *
     * Uses the smallest possible catalog query (one row) — the answer this needs is the envelope,
     * not the page. The picker fetches real pages itself, and only while it is open. */
    async loadModelPicker(taskId: string) {
      // Claimed before the call so a read started earlier can no longer win, even on the
      // synchronous path below.
      const token = (modelPickerToken += 1);
      if (!window.sprintCoder || typeof window.sprintCoder.models?.query !== 'function') {
        // No `models` API at all: the Composer must keep the legacy chip forever, not wait.
        set({ modelPicker: { taskId, enabled: false, selection: null } });
        return;
      }
      const applies = () =>
        shouldApplyModelPickerAnswer({
          requestTaskId: taskId,
          requestToken: token,
          currentTaskId: get().selectedTaskId,
          latestToken: modelPickerToken,
        });
      try {
        const result = await window.sprintCoder.models.query({
          taskId,
          text: '',
          connectionIds: [],
          providerIds: [],
          accessTypes: [],
          capabilities: [],
          availableOnly: true,
          cursor: null,
          limit: 1,
        });
        // Stale two ways: the Task moved on, or a newer read/write was started while this was in
        // flight — a read that predates the user's latest choice would silently undo it.
        if (!applies()) return;
        set({
          modelPicker: {
            taskId,
            enabled: result.multiProviderModelPickerV2,
            selection: result.selection,
          },
        });
        // The parallel settings read can finish before the catalog has been populated.
        const selected = result.selection;
        const offer = get().runtime.officialPersistentOffer;
        const status = get().turnByTask[taskId]?.status;
        if (
          applies() &&
          selected?.requestedProvider === 'openai' &&
          selected.requestedModel === 'gpt-6.3-astra' &&
          selected.connectionId &&
          !selected.connectionId.startsWith('builtin:') &&
          status !== 'running' &&
          status !== 'canceling' &&
          (offer?.taskId !== taskId || offer.connectionId !== selected.connectionId)
        )
          await get().loadRuntime();
      } catch {
        // A failed probe degrades to the legacy chip rather than to no picker at all.
        if (!applies()) return;
        set({ modelPicker: { taskId, enabled: false, selection: null } });
      }
    },

    /** Writes the canonical per-Task model selection (UI slice U1b).
     *
     * Optimistic like the other selectors here, and followed by `loadRuntime()` so the legacy
     * Runtime/Effort chips reflect the same choice — Main derives the built-in runtime kind and
     * model from the selection, so leaving them stale would show two answers at once. */
    async setModelSelection(taskId: string, selection: ModelSelection) {
      if (!window.sprintCoder || typeof window.sprintCoder.models?.setSelection !== 'function')
        return;
      const previous = get().modelPicker;
      invalidatePersistent();
      const finishAttachmentSelectionChange = beginAttachmentSelectionChange(taskId);
      // A write is an intent too, so it takes a token: an in-flight read issued before it must not
      // land afterwards and undo the choice the user just made.
      const token = (modelPickerToken += 1);
      // Optimistic only against this Task's own snapshot — writing it over another Task's would
      // have to invent that Task's `enabled`, and guessing there swaps the whole picker.
      if (canApplyOptimisticSelection(previous, taskId))
        set({ modelPicker: { taskId, enabled: previous.enabled, selection } });
      try {
        const saved = await window.sprintCoder.models.setSelection(taskId, selection);
        if (
          shouldApplyModelPickerAnswer({
            requestTaskId: taskId,
            requestToken: token,
            currentTaskId: get().selectedTaskId,
            latestToken: modelPickerToken,
          })
        )
          // `enabled` is re-read rather than reused from `previous`: a read may have resolved the
          // flag while this write was in flight, and reinstating the older value would flip the
          // Composer back to the legacy chip for no reason.
          set({ modelPicker: { taskId, enabled: get().modelPicker.enabled, selection: saved } });
        await get().loadRuntime();
        void get().loadSkills();
      } catch (err) {
        // Task-safe: only undoes this write, and only while the store still holds it. A rejection
        // that arrives after the user switched Tasks must not restore the old Task's snapshot over
        // the new one — that would strand the Composer on another Task's selection (or on its
        // `enabled`, dropping it back to the legacy chip).
        set({
          modelPicker: rollbackModelPicker({
            current: get().modelPicker,
            previous,
            taskId,
            attempted: selection,
          }),
        });
        set({ error: describeError(err) });
      } finally {
        await finishAttachmentSelectionChange();
      }
    },

    async setRuntime(kind: RuntimeKind) {
      if (!window.sprintCoder || typeof window.sprintCoder.settings?.setRuntime !== 'function')
        return;
      const previous = get().runtime;
      const taskId = get().selectedTaskId;
      if (previous.kind === kind) return;
      invalidatePersistent();
      const finishAttachmentSelectionChange = beginAttachmentSelectionChange(taskId);
      const optimistic = { ...previous, kind, persistentOffer: undefined };
      set({ runtime: optimistic, persistentToken: null });
      const generation = (runtimeSelectionGeneration.kind += 1);
      try {
        await window.sprintCoder.settings.setRuntime(kind, taskId ?? undefined);
        await get().loadRuntime();
        void get().loadSkills();
        await refreshModelPicker(get);
      } catch (err) {
        // A rejection that arrives after the user moved to another Task must not write this
        // Task's snapshot (or its error) over the Task now on screen.
        if (get().selectedTaskId !== taskId) return;
        set((state) => ({
          runtime: rollbackRuntimeSelection(
            state.runtime,
            optimistic,
            previous,
            'kind',
            generation,
          ),
        }));
        const code = errorCode(err);
        if (code === 'RUNTIME_UNAVAILABLE') {
          get().showToast(
            kind === 'claude'
              ? 'Claude CLIが見つからないため切り替えできません'
              : kind === 'grok'
                ? 'Grok CLIが見つからないため切り替えできません'
                : 'Codex CLIが見つからないため切り替えできません',
          );
        } else {
          set({ error: describeError(err) });
        }
      } finally {
        await finishAttachmentSelectionChange();
      }
    },

    async setModel(model: string) {
      if (!window.sprintCoder || typeof window.sprintCoder.settings?.setModel !== 'function')
        return;
      const previous = get().runtime;
      const taskId = get().selectedTaskId;
      if (previous.model === model || !previous.models.some(({ id }) => id === model)) return;
      invalidatePersistent();
      const finishAttachmentSelectionChange = beginAttachmentSelectionChange(taskId);
      const optimistic = { ...previous, model, persistentOffer: undefined };
      set({ runtime: optimistic, persistentToken: null });
      const generation = (runtimeSelectionGeneration.model += 1);
      try {
        await window.sprintCoder.settings.setModel(model, taskId ?? undefined);
        await get().loadRuntime();
        await refreshModelPicker(get);
      } catch (err) {
        if (get().selectedTaskId !== taskId) return;
        set((state) => ({
          runtime: rollbackRuntimeSelection(
            state.runtime,
            optimistic,
            previous,
            'model',
            generation,
          ),
          error: describeError(err),
        }));
      } finally {
        await finishAttachmentSelectionChange();
      }
    },

    async setEffort(effort: ClaudeEffort) {
      if (!window.sprintCoder || typeof window.sprintCoder.settings?.setEffort !== 'function')
        return;
      const previous = get().runtime;
      const taskId = get().selectedTaskId;
      if (previous.effort === effort) return;
      const optimistic = { ...previous, effort };
      set({ runtime: optimistic, persistentToken: null });
      const generation = (runtimeSelectionGeneration.effort += 1);
      try {
        await window.sprintCoder.settings.setEffort(effort);
        await get().loadRuntime();
      } catch (err) {
        if (get().selectedTaskId !== taskId) return;
        set((state) => ({
          runtime: rollbackRuntimeSelection(
            state.runtime,
            optimistic,
            previous,
            'effort',
            generation,
          ),
          error: describeError(err),
        }));
      }
    },

    async setCodexEffort(effort: string) {
      if (!window.sprintCoder || typeof window.sprintCoder.settings?.setCodexEffort !== 'function')
        return;
      const previous = get().runtime;
      const taskId = get().selectedTaskId;
      if (effort === 'persistent' || previous.codexEffort === effort) return;
      const optimistic = { ...previous, codexEffort: effort };
      set({ runtime: optimistic, persistentToken: null });
      const generation = (runtimeSelectionGeneration.codexEffort += 1);
      try {
        await window.sprintCoder.settings.setCodexEffort(effort, taskId ?? undefined);
        await get().loadRuntime();
      } catch (err) {
        if (get().selectedTaskId !== taskId) return;
        set((state) => ({
          runtime: rollbackRuntimeSelection(
            state.runtime,
            optimistic,
            previous,
            'codexEffort',
            generation,
          ),
          error: describeError(err),
        }));
      }
    },

    async setAccessPreset(taskId: string, preset: AccessPreset) {
      if (!window.sprintCoder || typeof window.sprintCoder.permissions?.set !== 'function') return;
      if (get().permissionChangeByTask[taskId] !== undefined) return;
      const previous = get().permissionByTask[taskId] ?? { preset: 'ask', policyEpoch: 0 };
      // Full access chosen again still reaches Main, which then asks its confirmation once more if
      // the one accepted earlier did not name desktop control; the policy itself does not change.
      if (previous.preset === preset && preset !== 'full') return;
      set((state) => ({
        permissionChangeByTask: { ...state.permissionChangeByTask, [taskId]: preset },
      }));
      try {
        const permission = await window.sprintCoder.permissions.set(
          taskId,
          preset,
          previous.policyEpoch,
        );
        if ((get().permissionByTask[taskId]?.policyEpoch ?? 0) > permission.policyEpoch) return;
        rememberAccessPreset(permission.preset);
        set((state) => ({
          permissionByTask:
            (state.permissionByTask[taskId]?.policyEpoch ?? 0) <= permission.policyEpoch
              ? { ...state.permissionByTask, [taskId]: permission }
              : state.permissionByTask,
        }));
      } catch (err) {
        const userCanceled = errorCode(err) === 'USER_CANCELED';
        let restored = previous;
        try {
          restored = await window.sprintCoder.permissions.get(taskId);
        } catch {
          // Keep the last confirmed local value when refresh is unavailable.
        }
        set((state) => ({
          permissionByTask:
            (state.permissionByTask[taskId]?.policyEpoch ?? 0) <= restored.policyEpoch
              ? { ...state.permissionByTask, [taskId]: restored }
              : state.permissionByTask,
          ...(userCanceled ? {} : { error: describeError(err) }),
        }));
      } finally {
        set((state) => ({
          permissionChangeByTask: { ...state.permissionChangeByTask, [taskId]: undefined },
        }));
      }
    },

    async resolveApproval(
      taskId: string,
      approvalId: string,
      decision: ApprovalDecision,
      userInputSelection?: number,
      grantScope?: 'app',
    ) {
      if (!window.sprintCoder || typeof window.sprintCoder.approvals?.resolve !== 'function')
        return;
      const approval = (get().approvalsByTask[taskId] ?? []).find(({ id }) => id === approvalId);
      if (approval === undefined || get().resolvingApprovalIds[approvalId]) return;
      set((state) => ({
        resolvingApprovalIds: { ...state.resolvingApprovalIds, [approvalId]: true },
      }));
      try {
        const resolved = await window.sprintCoder.approvals.resolve({
          taskId,
          approvalId,
          decision,
          ...(userInputSelection === undefined ? {} : { userInputSelection }),
          ...(grantScope === undefined ? {} : { grantScope }),
          expectedRevision: approval.revision,
          expectedPolicyEpoch: approval.policyEpoch,
          challenge: approval.challenge,
        });
        set((state) => ({
          ...closeApprovalCard(state, taskId, approval.turnId, approvalId),
          approvalHistoryByTask: {
            ...state.approvalHistoryByTask,
            [taskId]: upsertApprovalHistory(state.approvalHistoryByTask[taskId] ?? [], resolved),
          },
        }));
      } catch (err) {
        // contextBridge may preserve only Error.message. Match the fixed message rather than
        // displaying any transport or validation exception.
        const error =
          err instanceof Error && err.message === APPROVAL_POLICY_CHANGED_MESSAGE
            ? APPROVAL_POLICY_CHANGED_MESSAGE
            : APPROVAL_DECISION_FAILED_MESSAGE;
        set({ error });
        return error;
      } finally {
        set((state) => ({
          resolvingApprovalIds: { ...state.resolvingApprovalIds, [approvalId]: undefined },
        }));
      }
    },

    async selectTask(taskId: string) {
      if (get().selectedTaskId !== taskId) taskSwitchGeneration += 1;
      const generation = ++taskSelectionGeneration;
      const isCurrentSelection = () =>
        taskSelectionGeneration === generation && get().selectedTaskId === taskId;
      // Live bodies belong to the Task that produced them; carrying them across a switch would show
      // one Task's file under another's name (issue #39).
      if (get().selectedTaskId !== taskId) {
        invalidatePersistent();
        clearFileEdits();
        set({
          liveEditTaskId: null,
          skillCatalog: [],
          skillCatalogRevision: null,
          skillCatalogTaskId: null,
        });
      }
      set((state) => ({
        selectedTaskId: taskId,
        ...(state.selectedTaskId !== taskId && {
          displayOrdersByTask: invalidateCancellationOrders(state, taskId),
          stageAnnouncement: '',
        }),
        terminalTurnsByTask: { ...state.terminalTurnsByTask, [taskId]: new Map() },
        contextInput: null,
        loadingMessages: true,
        error: null,
        latestFailedTurnIdByTask: { ...state.latestFailedTurnIdByTask, [taskId]: undefined },
      }));
      if (currentUnsubscribe) {
        currentUnsubscribe();
        currentUnsubscribe = null;
        currentSubscribedTaskId = null;
      }
      if (currentTeamUnsubscribe) {
        currentTeamUnsubscribe();
        currentTeamUnsubscribe = null;
      }
      set((state) => ({
        teamViewOpen: false,
        teamBusy: !!state.teamBusyByTask[taskId],
        teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
      }));
      void restoreDraft(taskId, apply, get);
      void get().refreshSkillSelection(taskId);
      void get().loadSkills();
      void refreshTaskWorkspace(taskId);
      void loadPermission(taskId, apply, get);
      // The model selection is per-Task (UI slice U1b), so both the legacy chips' source and the
      // V2 picker's flag/selection have to be re-read on every switch — not just at init.
      void get().loadRuntime();
      void get().loadModelPicker(taskId);
      // Fetched alongside the other per-task reads rather than reconstructed from replayed events:
      // metadata only, so this stays cheap even for a Task with many images (issue #11).
      // Read rather than replayed: the event port only carries events newer than the snapshot's
      // lastSeq, so reopening a Task would otherwise show an empty edit history (issue #37).
      if (typeof window.sprintCoder?.files?.list === 'function')
        void window.sprintCoder.files
          .list(taskId)
          .then((records) => {
            if (!isCurrentSelection()) return;
            apply((state) => ({
              fileChangesByTask: { ...state.fileChangesByTask, [taskId]: records },
            }));
          })
          .catch(() => undefined);

      if (typeof window.sprintCoder?.images?.list === 'function')
        void window.sprintCoder.images
          .list(taskId)
          .then((images) => {
            if (!isCurrentSelection()) return;
            apply((state) => ({ imagesByTask: { ...state.imagesByTask, [taskId]: images } }));
          })
          .catch(() => undefined);

      void get().loadGraphVersions(taskId);

      if (!window.sprintCoder) {
        set((state) => ({
          loadingMessages: false,
          displayOrdersByTask: invalidateCancellationOrders(state, taskId),
        }));
        return;
      }
      const sprintCoder = window.sprintCoder;

      const snapshotRequest =
        typeof sprintCoder.turns.snapshot === 'function'
          ? sprintCoder.turns.snapshot(taskId).catch(() => null)
          : Promise.resolve(null);
      // Replay starts after the snapshot's lastSeq. Read persisted messages afterwards so a
      // terminal event already covered by the snapshot cannot leave its message out of history.
      const [messagesResult, snapshot, commandsResult, approvalHistoryResult] = await Promise.all([
        snapshotRequest
          .then(() => sprintCoder.tasks.messages(taskId))
          .then((v) => ({ ok: true as const, v }))
          .catch((err: unknown) => ({ ok: false as const, err })),
        snapshotRequest,
        typeof sprintCoder.commands?.list === 'function'
          ? snapshotRequest
              .then(() => sprintCoder.commands.list(taskId))
              .then(async (commands) => {
                const cards = await Promise.all(
                  commands.map(async (command): Promise<CommandCardState> => {
                    const output = await sprintCoder.commands
                      .outputTail({ taskId, commandId: command.id, maxBytes: 131_072 })
                      .catch(() => ({ items: [] as CommandOutputRecord[] }));
                    return { command, tail: projectCommandTail(output.items) };
                  }),
                );
                return { ok: true as const, cards };
              })
              .catch((err: unknown) => ({ ok: false as const, err }))
          : Promise.resolve({ ok: true as const, cards: [] as CommandCardState[] }),
        typeof sprintCoder.approvals?.listRecent === 'function'
          ? sprintCoder.approvals
              .listRecent(taskId)
              .then((approvals) => ({ ok: true as const, approvals }))
              .catch((err: unknown) => ({ ok: false as const, err }))
          : Promise.resolve({ ok: true as const, approvals: [] as ApprovalSummary[] }),
      ]);

      // Nothing from these reads lands unless this is still the newest selection (issue #863): a
      // reselection of the same Task (A→B→A, or clicking the selected Task again) starts newer
      // reads, and an older snapshot arriving after them would roll the rows, counts and lastSeq
      // back while the newer selection's subscription has already resumed after its own lastSeq.
      if (!isCurrentSelection()) return;

      const verifyAtCommit =
        messagesResult.ok &&
        snapshot?.displayOrders?.some((o) => o.conclusion && 'kind' in o.conclusion)
          ? await verifyCancellationOrders(taskId, snapshot, messagesResult.v, isCurrentSelection)
          : undefined;
      if (!isCurrentSelection()) return;

      // Commit messages, cards and their sequence evidence together. Otherwise a
      // subscriber can render newer rows using the previous selection's order.
      // A queued Turn can start between snapshot() and the two list reads.
      // Keep its rows (including unsequenced steering messages), but wait for
      // turn.accepted before giving it a display slot. Older snapshots lack
      // this cut, so retain their existing history fallback.
      const awaiting = new Set<string>();
      if (snapshot?.knownTurnIds) {
        const known = new Set(snapshot.knownTurnIds);
        if (messagesResult.ok)
          for (const { turnId } of messagesResult.v)
            if (turnId && !known.has(turnId)) awaiting.add(turnId);
        if (commandsResult.ok)
          for (const { command } of commandsResult.cards)
            if (!known.has(command.turnId)) awaiting.add(command.turnId);
      }
      const restoreHistory = (state: AppState): Partial<AppState> => ({
        awaitingTurnIdsByTask: { ...state.awaitingTurnIdsByTask, [taskId]: awaiting },
        loadingMessages: false,
        ...(messagesResult.ok
          ? { messagesByTask: { ...state.messagesByTask, [taskId]: messagesResult.v } }
          : { error: describeError(messagesResult.err) }),
        ...((commandsResult.ok || snapshot) && {
          commandsByTask: {
            ...state.commandsByTask,
            [taskId]: mergeRestoredCommands(
              commandsResult.ok ? commandsResult.cards : [],
              state.commandsByTask[taskId] ?? [],
            ),
          },
        }),
      });
      if (!snapshot)
        apply((state) => {
          const history = {
            ...restoreHistory(state),
            displayOrdersByTask: invalidateCancellationOrders(state, taskId),
          };
          const turn = state.turnByTask[taskId];
          if (!turn?.progress || (turn.status !== 'running' && turn.status !== 'canceling'))
            return history;
          // Replay may not have a next event. A cached operation is no longer confirmed.
          const neutral: TurnRuntimeState = {
            ...turn,
            progress: { round: turn.progress.round, phase: 'idle' },
          };
          return {
            ...history,
            turnByTask: { ...state.turnByTask, [taskId]: neutral },
            ...(turn.status === 'running' &&
              state.stageAnnouncement && {
                stageAnnouncement: runningAnnouncement(neutral, history.commandsByTask?.[taskId]),
              }),
          };
        });

      if (approvalHistoryResult.ok) {
        apply((state) => ({
          approvalHistoryByTask: {
            ...state.approvalHistoryByTask,
            [taskId]: approvalHistoryResult.approvals.filter(
              (approval) => approval.state === 'resolved' || approval.state === 'canceled',
            ),
          },
        }));
      }

      // The kept Auto decision rows come in the snapshot, read with its lastSeq and counts
      // (issue #863): a decision recorded while the snapshot waited for the Task's mailbox is in
      // the rows and the counts together, or in neither and replayed after lastSeq.
      // Decisions still queued from the previous subscription are in this snapshot already.
      if (snapshot) discardQueuedAutoDecisionsThrough(taskId, snapshot.lastSeq);
      const snapshotAutoDecisions = snapshot?.autoDecisions;
      if (snapshotAutoDecisions !== undefined) {
        apply((state) => ({
          autoDecisionsByTask: {
            ...state.autoDecisionsByTask,
            [taskId]: snapshotAutoDecisions,
          },
        }));
      }
      // The snapshot counts every Auto decision up to its lastSeq, read in the same call, and the
      // subscription below resumes after lastSeq, so each decision is counted exactly once.
      if (snapshot?.autoDecisionCounts !== undefined) {
        const byTurn: Record<string, AutoDecisionTally> = {};
        for (const { turnId, allow, allowOnce, deny } of snapshot.autoDecisionCounts)
          byTurn[turnId] = { allow, allowOnce, deny };
        const loaded: AutoDecisionCountState = { throughSeq: snapshot.lastSeq, byTurn };
        apply((state) => ({
          autoDecisionCountsByTask: { ...state.autoDecisionCountsByTask, [taskId]: loaded },
        }));
      }

      let afterSeq: number | undefined;
      if (snapshot) {
        afterSeq = snapshot.lastSeq;
        if (!isCurrentSelection()) return;
        const projection = hydrateTaskTurn(snapshot);
        const current = get();
        const history = restoreHistory(current);
        const previous = current.turnByTask[taskId];
        const turn = projection.turn;
        // A pending stop is local. Keep it only if the snapshot still has that same Turn,
        // so a failed stop can resume from the recovered stage and command cards.
        if (turn && previous?.turnId === turn.turnId && previous.status === 'canceling') {
          turn.status = 'canceling';
        }
        // A gap can cover the last event. Reconcile the live region with the restored
        // view in the same update, without announcing history on a Task switch.
        let stageAnnouncement = '';
        if (turn && current.stageAnnouncement) {
          stageAnnouncement =
            turn.status === 'canceling'
              ? STOPPING_ANNOUNCEMENT
              : runningAnnouncement(turn, history.commandsByTask?.[taskId]);
        }
        const verifiedCancellations = verifyAtCommit?.();
        apply((state) => ({
          ...history,
          stageAnnouncement,
          terminalTurnsByTask: {
            ...state.terminalTurnsByTask,
            [taskId]: restoredTerminals(
              taskId,
              snapshot,
              messagesResult.ok ? messagesResult.v : [],
            ),
          },
          displayOrdersByTask: {
            ...state.displayOrdersByTask,
            [taskId]: new Map(
              snapshot.displayOrders
                ?.filter(
                  (order) =>
                    order.taskId === taskId &&
                    order.throughSeq <= snapshot.lastSeq &&
                    (!order.conclusion ||
                      !('kind' in order.conclusion) ||
                      verifiedCancellations?.has(order)),
                )
                .map((order) => [order.turnId, order]),
            ),
          },
          turnByTask: { ...state.turnByTask, [taskId]: projection.turn },
          toolsDisabledTurnIdsByTask: {
            ...state.toolsDisabledTurnIdsByTask,
            [taskId]: snapshot.toolsDisabledTurnIds ?? [],
          },
          queuedByTask: { ...state.queuedByTask, [taskId]: projection.queued },
          lastSeqByTask: { ...state.lastSeqByTask, [taskId]: snapshot.lastSeq },
          contextUsageByTask: snapshot.contextUsage
            ? { ...state.contextUsageByTask, [taskId]: snapshot.contextUsage }
            : state.contextUsageByTask,
          approvalsByTask: {
            ...state.approvalsByTask,
            [taskId]: snapshot.pendingApprovals ?? [],
          },
          activatedSkillsByTask: {
            ...state.activatedSkillsByTask,
            [taskId]: snapshot.activatedSkills ?? [],
          },
          turnDiffByTask: {
            ...state.turnDiffByTask,
            [taskId]: snapshot.latestTurnDiff ?? undefined,
          },
          interruptedTurnIdsByTask: {
            ...state.interruptedTurnIdsByTask,
            [taskId]: snapshot.interruptedTurnIds ?? [],
          },
          canceledTurnIdsByTask: {
            ...state.canceledTurnIdsByTask,
            [taskId]: snapshot.canceledTurnIds ?? [],
          },
          turnOutcomesByTask: {
            ...state.turnOutcomesByTask,
            [taskId]: new Map(
              (snapshot.turnOutcomes ?? []).map(({ turnId, state }) => [turnId, state]),
            ),
          },
          turnFailuresByTask: {
            ...state.turnFailuresByTask,
            [taskId]: Object.fromEntries(
              (snapshot.turnFailures ?? []).map(({ turnId, reason }) => [turnId, reason]),
            ),
          },
          latestFailedTurnIdByTask: {
            ...state.latestFailedTurnIdByTask,
            [taskId]: snapshot.latestFailedTurnId,
          },
        }));
      }

      if (!isCurrentSelection()) return;
      subscribeToTask(taskId, apply, get, afterSeq);
      void get().refreshDraftAttachments(taskId);
      if (typeof sprintCoder.teams?.subscribe === 'function') {
        subscribeToTeam(taskId, isCurrentSelection);
      } else if (typeof sprintCoder.teams?.get === 'function') {
        try {
          const team = await sprintCoder.teams.get(taskId);
          if (isCurrentSelection())
            set((state) => ({
              teamByTask: { ...state.teamByTask, [taskId]: team },
              teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
            }));
        } catch {
          if (isCurrentSelection())
            set((state) => ({
              teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: true },
            }));
        }
      }
    },

    async createTask(projectId?: string, options?: CreateTaskOptions) {
      if (!window.sprintCoder) return null;
      set({ error: null });
      if (options?.reuseUnstarted !== false) {
        // Pressing "新規タスク" again must not pile up empty Tasks in the DB: an unstarted Task in
        // the same place is opened as it is. Its draft, title, workspace and access preset stay.
        const state = get();
        let reusable = reusableTaskForCreation(state, projectId ?? null);
        if (reusable && MODEL_SUPPLEMENT_ENABLED && window.sprintCoder.modelSupplement) {
          const generation = taskSelectionGeneration;
          try {
            reusable = await window.sprintCoder.modelSupplement.unstarted({
              taskId: reusable.id,
              expectedProjectId: reusable.projectId,
            });
          } catch (err) {
            if (generation === taskSelectionGeneration) set({ error: describeError(err) });
            return null;
          }
          if (
            generation !== taskSelectionGeneration ||
            (reusable && get().sendingByTask[reusable.id])
          )
            return null;
        }
        if (reusable !== null) {
          if (state.selectedTaskId !== reusable.id) await get().selectTask(reusable.id);
          return reusable;
        }
      }
      try {
        const preset = accessPresetForNewTask();
        const initialPreset = preset === 'full' ? 'ask' : preset;
        const task = await window.sprintCoder.tasks.create({
          ...(projectId === undefined ? {} : { projectId }),
          // Full access still needs the separate native confirmation. Start at Ask until accepted.
          ...(initialPreset === 'auto' ? {} : { initialAccessPreset: initialPreset }),
        });
        set((state) => ({
          tasks: [task, ...state.tasks],
          permissionByTask: {
            ...state.permissionByTask,
            [task.id]: { preset: initialPreset, policyEpoch: 0 },
          },
        }));
        await get().selectTask(task.id);
        // `setAccessPreset` crosses the permissions IPC boundary. Main asks for native confirmation
        // the first time `full` is accepted on this installation; declining leaves the newly
        // created Task at the initial `ask` preset.
        if (preset === 'full') await get().setAccessPreset(task.id, preset);
        if (projectId !== undefined) void get().refreshProjects();
        return task;
      } catch (err) {
        set({ error: describeError(err) });
        return null;
      }
    },

    async refreshProjects() {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.list !== 'function') {
        projectRefreshToken += 1;
        set({ projectLoadState: 'unavailable', projectLoadError: null });
        return;
      }
      const requestToken = ++projectRefreshToken;
      const { projectLoadState: previous, projects: projectsAtRequest } = get();
      const startingRevisions = new Map(
        projectsAtRequest.map(({ id, revision }) => [id, revision]),
      );
      set({
        projectLoadState: projectRefreshState(previous, 'start'),
        projectLoadError: null,
      });
      try {
        const projects = await window.sprintCoder.projects.list();
        if (requestToken !== projectRefreshToken) return;
        set((state) => {
          // The list may have been read before another Project save completed.
          const savedWhileLoading = new Map(
            state.projects
              .filter(({ id, revision }) => revision > (startingRevisions.get(id) ?? -1))
              .map((project) => [project.id, project]),
          );
          const refreshed = projects.map((project) => {
            const saved = savedWhileLoading.get(project.id);
            savedWhileLoading.delete(project.id);
            return saved && saved.revision > project.revision ? saved : project;
          });
          return {
            projects: [...savedWhileLoading.values(), ...refreshed],
            projectLoadState: projectRefreshState(previous, 'success'),
            projectLoadError: null,
          };
        });
      } catch (err) {
        if (requestToken !== projectRefreshToken) return;
        set((state) => ({
          projectLoadState: projectRefreshState(state.projectLoadState, 'failure'),
          projectLoadError: describeError(err),
        }));
      }
    },

    async createProject(name: string, folders = []) {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.create !== 'function')
        return null;
      try {
        const created = await window.sprintCoder.projects.create({ name, folders });
        set((state) => {
          // A successful create confirms only one row, not the freshness of the list.
          const listLoading =
            state.projectLoadState === 'loading' || state.projectLoadState === 'refreshing';
          return {
            projects: [created, ...state.projects],
            projectLoadState: listLoading
              ? 'refreshing'
              : state.projectLoadState === 'ready'
                ? 'ready'
                : 'stale',
          };
        });
        return created;
      } catch (err) {
        set({ error: describeError(err) });
        return null;
      }
    },

    async pickProjectFolders() {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.pickFolders !== 'function')
        return { canceled: true };
      try {
        return await window.sprintCoder.projects.pickFolders();
      } catch (err) {
        set({ error: describeError(err) });
        return { canceled: true };
      }
    },

    async listProjectFolders(projectId) {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.folders?.list !== 'function')
        return null;
      try {
        return await window.sprintCoder.projects.folders.list({ projectId });
      } catch (err) {
        set({ error: describeError(err) });
        return null;
      }
    },

    async replaceProjectFolders(projectId, expectedRevision, folders) {
      if (
        !window.sprintCoder ||
        typeof window.sprintCoder.projects?.folders?.replace !== 'function'
      )
        return null;
      try {
        const updated = await window.sprintCoder.projects.folders.replace({
          projectId,
          expectedRevision,
          folders,
        });
        set((state) => ({
          projects: state.projects.map((project) => (project.id === projectId ? updated : project)),
        }));
        return updated;
      } catch (err) {
        set({ error: describeError(err) });
        void get().refreshProjects();
        return null;
      }
    },

    setProjectSwitching(taskId, switching) {
      set((state) => ({
        projectSwitchingByTask: {
          ...state.projectSwitchingByTask,
          [taskId]: switching || undefined,
        },
      }));
    },

    async updateProject(projectId, expectedRevision, patch, onFailure) {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.update !== 'function') {
        if (onFailure) {
          onFailure('プロジェクトの保存機能を利用できません。');
          void get().refreshProjects();
        }
        return null;
      }
      try {
        const updated = await window.sprintCoder.projects.update({
          projectId,
          expectedRevision,
          ...patch,
        });
        set((state) => ({
          projects: state.projects.map((project) => (project.id === projectId ? updated : project)),
        }));
        return updated;
      } catch (err) {
        const message = describeError(err);
        if (onFailure) onFailure(message);
        else set({ error: message });
        void get().refreshProjects();
        return null;
      }
    },

    async selectTaskWorkspace(taskId) {
      const workspace = window.sprintCoder?.workspace;
      if (typeof workspace?.select !== 'function') return;
      const isStandalone = () => get().tasks.find(({ id }) => id === taskId)?.projectId === null;
      if (!isStandalone()) return;
      const isCurrentRevision = captureWorkspaceRevision(taskId);
      const isCurrent = () => isCurrentRevision() && isStandalone();
      try {
        const selected = await workspace.select(taskId);
        if (selected === null || !isCurrent()) return;
        advanceWorkspaceRevision(taskId);
        set((state) => ({
          workspaceByTask: { ...state.workspaceByTask, [taskId]: selected },
        }));
      } catch (error) {
        if (isCurrent()) throw error;
      }
    },

    async assignTaskToProject(taskId, projectId, onlyUnstarted = false) {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.assignTask !== 'function')
        return null;
      const task = get().tasks.find(({ id }) => id === taskId);
      if (task === undefined) return null;
      try {
        const input = { taskId, expectedProjectId: task.projectId, projectId };
        const updated =
          onlyUnstarted && MODEL_SUPPLEMENT_ENABLED && window.sprintCoder.modelSupplement
            ? await window.sprintCoder.modelSupplement.unstarted(input)
            : await window.sprintCoder.projects.assignTask(input);
        if (updated === null) return rejectProjectChange(taskId);
        advanceWorkspaceRevision(taskId);
        set((state) => ({
          tasks: state.tasks.map((candidate) => (candidate.id === taskId ? updated : candidate)),
          workspaceByTask: { ...state.workspaceByTask, [taskId]: null },
        }));
        void get().refreshProjects();
        await refreshTaskWorkspace(taskId);
        return updated;
      } catch (err) {
        set({ error: describeError(err) });
        return null;
      }
    },

    async unassignTaskFromProject(taskId, onlyUnstarted = false) {
      if (!window.sprintCoder || typeof window.sprintCoder.projects?.unassignTask !== 'function')
        return null;
      const task = get().tasks.find(({ id }) => id === taskId);
      if (task === undefined) return null;
      try {
        const input = { taskId, expectedProjectId: task.projectId };
        const updated =
          onlyUnstarted && MODEL_SUPPLEMENT_ENABLED && window.sprintCoder.modelSupplement
            ? await window.sprintCoder.modelSupplement.unstarted({ ...input, projectId: null })
            : await window.sprintCoder.projects.unassignTask(input);
        if (updated === null) return rejectProjectChange(taskId);
        advanceWorkspaceRevision(taskId);
        set((state) => ({
          tasks: state.tasks.map((candidate) => (candidate.id === taskId ? updated : candidate)),
          workspaceByTask: { ...state.workspaceByTask, [taskId]: null },
        }));
        void get().refreshProjects();
        await refreshTaskWorkspace(taskId);
        return updated;
      } catch (err) {
        set({ error: describeError(err) });
        return null;
      }
    },

    async renameTask(taskId: string, title: string) {
      if (!window.sprintCoder) return;
      const trimmed = title.trim();
      if (!trimmed) return;
      try {
        const updated = await window.sprintCoder.tasks.rename(taskId, trimmed);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? keepTaskActivity(updated, t) : t)),
        }));
        if (updated.projectId !== null) void get().refreshProjects();
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async setPinned(taskId: string, pinned: boolean) {
      if (!window.sprintCoder || typeof window.sprintCoder.tasks.setPinned !== 'function') return;
      try {
        const updated = await window.sprintCoder.tasks.setPinned(taskId, pinned);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? keepTaskActivity(updated, t) : t)),
        }));
        if (updated.projectId !== null) void get().refreshProjects();
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async setArchived(taskId: string, archived: boolean) {
      if (!window.sprintCoder || typeof window.sprintCoder.tasks.setArchived !== 'function')
        return null;
      try {
        const updated = await window.sprintCoder.tasks.setArchived(taskId, archived);
        set((state) => ({
          ...(archived
            ? {
                sideChatDraftByTask: { ...state.sideChatDraftByTask, [taskId]: '' },
                sideChatQuoteByTask: { ...state.sideChatQuoteByTask, [taskId]: undefined },
                sideChatViewByTask: { ...state.sideChatViewByTask, [taskId]: undefined },
              }
            : {}),
          tasks: state.tasks.map((t) =>
            t.id !== taskId
              ? t
              : // Main archives only a Task with nothing moving in it (issue #1225).
                archived
                ? { ...updated, activeTurnId: null, runningWork: null }
                : keepTaskActivity(updated, t),
          ),
        }));
        if (updated.projectId !== null) void get().refreshProjects();
        return null;
      } catch (err) {
        const message = describeError(err);
        set({ error: message });
        return message;
      }
    },

    async refreshTaskRunningWork(taskId: string) {
      if (typeof window.sprintCoder?.tasks?.runningWork !== 'function') return;
      try {
        const runningWork = await window.sprintCoder.tasks.runningWork(taskId);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, runningWork } : t)),
        }));
      } catch {
        // The snapshot stays as it was; Main checks afresh on the archive itself.
      }
    },

    async stopTaskCommands(taskId: string) {
      if (typeof window.sprintCoder?.commands?.stopTask !== 'function')
        return '実行中のコマンドを停止できませんでした。';
      try {
        const runningWork = await window.sprintCoder.commands.stopTask(taskId);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, runningWork } : t)),
        }));
        return null;
      } catch (err) {
        void get().refreshTaskRunningWork(taskId);
        return describeError(err);
      }
    },

    async setGoal(taskId: string, goal: string) {
      if (!window.sprintCoder || typeof window.sprintCoder.tasks.setGoal !== 'function') return;
      try {
        const updated = await window.sprintCoder.tasks.setGoal(taskId, goal);
        set((state) => ({ tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)) }));
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async startGoal(taskId: string, objective: string) {
      if (!window.sprintCoder?.goals) return false;
      const selectionRead = skillSelectionBeforeSend(taskId);
      if (selectionRead && !(await selectionRead)) return false;
      if (attachmentDraftIsUnresolved(get(), taskId)) return false;
      if (notifyPendingPermissionChange(get(), taskId)) return false;
      const selectedSkills = [...(get().skillSelectionByTask[taskId] ?? [])];
      try {
        const result = await window.sprintCoder.goals.start({
          taskId,
          objective,
          skills: selectedSkills,
        });
        set((state) => ({
          tasks: state.tasks.map((task) => (task.id === taskId ? result.task : task)),
        }));
        return true;
      } catch (err) {
        set({ error: describeError(err) });
        return false;
      }
    },

    async pauseGoal(taskId: string) {
      if (!window.sprintCoder?.goals) return;
      try {
        const updated = await window.sprintCoder.goals.pause(taskId);
        set((state) => ({
          tasks: state.tasks.map((task) => (task.id === taskId ? updated : task)),
        }));
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async resumeGoal(taskId: string) {
      if (!window.sprintCoder?.goals) return;
      const selectionRead = skillSelectionBeforeSend(taskId);
      if (selectionRead && !(await selectionRead)) return;
      if (notifyPendingPermissionChange(get(), taskId)) return;
      const selectedSkills = [...(get().skillSelectionByTask[taskId] ?? [])];
      try {
        const result = await window.sprintCoder.goals.resume(taskId, selectedSkills);
        set((state) => ({
          tasks: state.tasks.map((task) => (task.id === taskId ? result.task : task)),
        }));
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async clearGoal(taskId: string) {
      if (!window.sprintCoder?.goals) return;
      try {
        const updated = await window.sprintCoder.goals.clear(taskId);
        set((state) => ({
          tasks: state.tasks.map((task) => (task.id === taskId ? updated : task)),
        }));
      } catch (err) {
        set({ error: describeError(err) });
      }
    },

    async toggleTeamView(taskId: string) {
      if (!window.sprintCoder?.teams) return;
      if (get().teamViewOpen) {
        set({ teamViewOpen: false });
        return;
      }
      const isCurrentSelection = captureTaskView(taskId);
      if (!beginTeamOperation(taskId)) return;
      set({ error: null });
      try {
        if (
          get().teamLoadFailedByTask[taskId] &&
          typeof window.sprintCoder.teams.subscribe === 'function'
        ) {
          // The earlier subscription failed: entering the view must not show a Team that no longer
          // receives updates. Re-establish the stream; a repeated failure marks it again.
          set((state) => ({
            teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
          }));
          subscribeToTeam(taskId, isCurrentSelection);
        }
        let detail = await window.sprintCoder.teams.get(taskId);
        if (!isCurrentSelection()) return;
        if (detail === null) {
          await window.sprintCoder.teams.promote(taskId);
          if (!isCurrentSelection()) return;
          detail = await window.sprintCoder.teams.get(taskId);
        }
        if (!isCurrentSelection()) return;
        if (detail === null) throw new Error('Teamを取得できませんでした。Chatで続けられます。');
        set((state) => ({
          teamByTask: { ...state.teamByTask, [taskId]: detail },
          teamViewOpen: true,
        }));
      } catch (err) {
        if (isCurrentSelection()) set({ error: describeError(err) });
      } finally {
        finishTeamOperation(taskId);
      }
    },

    retryTeamUpdates(taskId: string) {
      const teams = window.sprintCoder?.teams;
      if (!teams || get().selectedTaskId !== taskId) return;
      const isCurrentSelection = captureTaskView(taskId);
      if (typeof teams.subscribe === 'function') {
        // A new stream replaces the lost one; its snapshot clears the mark.
        subscribeToTeam(taskId, isCurrentSelection);
        return;
      }
      if (typeof teams.get !== 'function') return;
      void teams
        .get(taskId)
        .then((fresh) => {
          if (isCurrentSelection())
            set((state) => ({
              teamByTask: { ...state.teamByTask, [taskId]: fresh },
              teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: false },
            }));
        })
        .catch(() => {
          if (isCurrentSelection())
            set((state) => ({
              teamLoadFailedByTask: { ...state.teamLoadFailedByTask, [taskId]: true },
            }));
        });
    },

    async stopTeamWorker(taskId: string, agentId: string) {
      const teams = window.sprintCoder?.teams;
      if (!teams) return;
      const isCurrentView = captureTaskView(taskId);
      await runTeamStop(agentId, async () => {
        try {
          await teams.stopWorker({ taskId, agentId });
          const detail = await teams.get(taskId);
          set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
        } catch (err) {
          if (isCurrentView()) set({ error: describeError(err) });
        }
      });
    },
    async resumeTeamMission(taskId: string, missionId: string) {
      if (!window.sprintCoder?.teams || !beginTeamOperation(taskId)) return;
      const isCurrentView = captureTaskView(taskId);
      set({ error: null });
      try {
        await window.sprintCoder!.teams.resumeMission({ taskId, missionId });
        const detail = await window.sprintCoder!.teams.get(taskId);
        set((state) => ({
          teamByTask: { ...state.teamByTask, [taskId]: detail },
        }));
      } catch (error) {
        if (isCurrentView()) set({ error: describeError(error) });
      } finally {
        finishTeamOperation(taskId);
      }
    },

    async resumeTeamExecution(taskId: string, executionId: string) {
      if (!window.sprintCoder?.teams || !beginTeamOperation(taskId)) return;
      const isCurrentView = captureTaskView(taskId);
      set({ error: null });
      try {
        const detail = await window.sprintCoder.teams.resumeExecution({ taskId, executionId });
        set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
      } catch (error) {
        if (isCurrentView()) set({ error: describeError(error) });
      } finally {
        finishTeamOperation(taskId);
      }
    },

    async resumeTeamExecutionIntegration(taskId: string, executionId: string) {
      if (!window.sprintCoder?.teams || !beginTeamOperation(taskId)) return;
      const isCurrentView = captureTaskView(taskId);
      set({ error: null });
      try {
        const detail = await window.sprintCoder.teams.resumeExecutionIntegration({
          taskId,
          executionId,
        });
        set((state) => ({
          teamByTask: { ...state.teamByTask, [taskId]: detail },
        }));
      } catch (error) {
        if (isCurrentView()) set({ error: describeError(error) });
      } finally {
        finishTeamOperation(taskId);
      }
    },

    async stopAllTeamWorkers(taskId: string) {
      const teams = window.sprintCoder?.teams;
      if (!teams) return;
      const isCurrentView = captureTaskView(taskId);
      await runTeamStop(taskId, async () => {
        // The Team Leader runs as the task's active Turn, separately from worker runtimes. Both
        // stops are sent at once: a slow or failed one must not leave the other running. Main
        // refuses new work from the Leader's Turn from the moment the Team stop arrives.
        // `cancelActiveTurn` reports its own failure.
        const leader = get().cancelActiveTurn(taskId, false);
        try {
          const detail = await teams.stopAll(taskId);
          set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
        } catch (err) {
          if (isCurrentView()) set({ error: describeError(err) });
        }
        await leader;
      });
    },

    async continueTeamPastLimit(
      taskId: string,
      executionId: string | null,
      expectedRevision: number,
      instruction?: string,
    ) {
      const teams = window.sprintCoder?.teams;
      if (!teams || !beginTeamOperation(taskId)) return;
      const isCurrentView = captureTaskView(taskId);
      set({ error: null });
      try {
        const detail = await teams.continuePastLimit({
          taskId,
          executionId,
          expectedRevision,
          ...(instruction === undefined ? {} : { instruction }),
        });
        set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
      } catch (error) {
        if (isCurrentView()) set({ error: describeError(error) });
      } finally {
        finishTeamOperation(taskId);
      }
    },

    async endTeamExecutionAtLimit(taskId: string, executionId: string) {
      const teams = window.sprintCoder?.teams;
      if (!teams) return;
      const isCurrentView = captureTaskView(taskId);
      await runTeamStop(executionId, async () => {
        try {
          const detail = await teams.endAtLimit({ taskId, executionId });
          set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
        } catch (err) {
          if (isCurrentView()) set({ error: describeError(err) });
        }
      });
    },

    async switchTeamLimitRule(taskId: string, expectedRevision: number) {
      const teams = window.sprintCoder?.teams;
      if (!teams || !beginTeamOperation(taskId))
        return {
          ok: false as const,
          message: 'いまは切り替えられません。少し待ってからお試しください。',
        };
      try {
        const detail = await teams.switchLimitRule({ taskId, expectedRevision });
        set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
        return { ok: true as const };
      } catch (err) {
        return { ok: false as const, message: `切り替えられませんでした: ${describeError(err)}` };
      } finally {
        finishTeamOperation(taskId);
      }
    },

    async updateTeamPolicy(
      taskId: string,
      policy: TeamPolicyValues,
      expectedRevision: number,
      countPastUsage?: boolean,
    ): Promise<{ ok: true } | { ok: false; message: string }> {
      if (typeof window.sprintCoder?.teams?.updatePolicy !== 'function')
        return { ok: false, message: 'この環境ではTeamのポリシーを変更できません。' };
      try {
        // `updatePolicy` returns the canonical TeamDetail, revision already bumped — so the store
        // takes the BACKEND's version wholesale rather than merging the form's values into the
        // detail it already had. There is no path here that writes a value the backend did not
        // confirm, which is what keeps the next save's `expectedRevision` honest.
        const detail = await window.sprintCoder.teams.updatePolicy({
          taskId,
          policy,
          expectedRevision,
          ...(countPastUsage === true ? { countPastUsage } : {}),
        });
        set((state) => ({ teamByTask: { ...state.teamByTask, [taskId]: detail } }));
        return { ok: true };
      } catch (err) {
        // Stale revision and invalid hierarchy both land here. The backend's own message names
        // which one it was; the added sentence is the recovery step, because "何番目の版" is not
        // something a user can act on by itself.
        return {
          ok: false,
          message: `保存できませんでした: ${describeError(err)} — Teamの状態が変わっている可能性があります。いったん閉じて最新の内容を読み込んでから、もう一度お試しください。`,
        };
      }
    },

    requestGraphOpen(taskId: string) {
      set((state) => ({
        graphOpenRequest: { taskId, nonce: (state.graphOpenRequest?.nonce ?? 0) + 1 },
      }));
    },

    async loadGraphVersions(taskId: string) {
      const api = window.sprintCoder?.graphs;
      if (typeof api?.history !== 'function') return;
      const markState = (next: GraphVersionsState) =>
        set((state) => ({
          graphVersionsStateByTask: {
            ...state.graphVersionsStateByTask,
            // A completed load is never downgraded by a later reload that is still in flight or failed.
            [taskId]:
              state.graphVersionsStateByTask[taskId] === 'loaded' && next !== 'loaded'
                ? 'loaded'
                : next,
          },
        }));
      markState('loading');
      const versions: GraphVersionRef[] = [];
      let beforeRenderRevision: number | undefined;
      // History is paged newest-first; a Task rarely has more than one page, and the cap keeps a
      // misbehaving cursor from looping forever.
      for (let page = 0; page < 20; page += 1) {
        let history: Awaited<ReturnType<typeof api.history>>;
        try {
          history = await api.history({
            taskId,
            ...(beforeRenderRevision === undefined ? {} : { beforeRenderRevision }),
          });
        } catch {
          markState('unavailable');
          return;
        }
        for (const version of history.versions)
          versions.push({
            id: version.id,
            revision: version.semanticRevision,
            renderRevision: version.renderRevision,
            title: version.title,
            kind: version.kind,
          });
        if (history.nextBeforeRenderRevision === null) break;
        beforeRenderRevision = history.nextBeforeRenderRevision;
      }
      set((state) => ({
        graphVersionsByTask: {
          ...state.graphVersionsByTask,
          [taskId]: mergeGraphVersions(state.graphVersionsByTask[taskId] ?? [], versions),
        },
      }));
      markState('loaded');
    },

    noteGraphVersion(view: GraphView) {
      set((state) => ({
        graphVersionsByTask: {
          ...state.graphVersionsByTask,
          [view.taskId]: mergeGraphVersions(state.graphVersionsByTask[view.taskId] ?? [], [
            {
              id: view.id,
              revision: view.revision,
              renderRevision: view.renderRevision,
              title: view.title,
              kind: view.kind,
            },
          ]),
        },
      }));
    },

    setDraft(taskId: string, text: string) {
      set((state) => ({
        draftByTask: { ...state.draftByTask, [taskId]: text },
        draftRevisionByTask: {
          ...state.draftRevisionByTask,
          [taskId]: (state.draftRevisionByTask[taskId] ?? 0) + 1,
        },
        goalDraftRecoveryRevisionByTask: {
          ...state.goalDraftRecoveryRevisionByTask,
          [taskId]: undefined,
        },
      }));
      persistDraftDebounced(taskId, text);
    },

    restoreFailedGoalDraft(taskId, expectedRevision, text) {
      let restored = false;
      set((state) => {
        if (state.draftRevisionByTask[taskId] !== expectedRevision) return state;
        restored = true;
        const revision = expectedRevision + 1;
        return {
          draftByTask: { ...state.draftByTask, [taskId]: text },
          draftRevisionByTask: { ...state.draftRevisionByTask, [taskId]: revision },
          goalDraftRecoveryRevisionByTask: {
            ...state.goalDraftRecoveryRevisionByTask,
            [taskId]: revision,
          },
        };
      });
      if (restored) persistDraftDebounced(taskId, text);
      return restored;
    },

    async refreshDraftAttachments(taskId: string, readCapability = true) {
      const api = window.sprintCoder?.attachments;
      if (!api) return;
      const revision = (get().attachmentRequestRevisionByTask[taskId] ?? 0) + 1;
      const acceptanceRevision = get().attachmentAcceptanceRevisionByTask[taskId] ?? 0;
      const mutationRevision = get().attachmentReconciliationByTask[taskId]?.minimumRequestRevision;
      set((state) => {
        const recovery = state.attachmentReconciliationByTask[taskId];
        return {
          attachmentRequestRevisionByTask: {
            ...state.attachmentRequestRevisionByTask,
            [taskId]: revision,
          },
          attachmentReconciliationByTask:
            recovery === undefined
              ? state.attachmentReconciliationByTask
              : {
                  ...state.attachmentReconciliationByTask,
                  [taskId]: { ...recovery, status: 'loading' },
                },
        };
      });
      try {
        let capabilityRead: Promise<void> | undefined;
        if (readCapability && !pendingAttachmentSelectionChanges.has(taskId)) {
          // A drop result can refresh the draft list while this model check is in flight.
          const request = Symbol();
          attachmentCapabilityRequests.set(taskId, request);
          capabilityRead = Promise.resolve(api.capability(taskId))
            .then((capability) => {
              if (capability === undefined || attachmentCapabilityRequests.get(taskId) !== request)
                return;
              // Image detection may have replaced the CLI catalog while the picker was open.
              const previous = get().attachmentCapabilityByTask[taskId];
              const renewOffer =
                get().selectedTaskId === taskId &&
                get().runtime.persistentOffer?.taskId === taskId &&
                previous?.selectionIdentity !== capability.selectionIdentity;
              if (renewOffer) invalidatePersistent();
              set((state) => ({
                attachmentCapabilityByTask: {
                  ...state.attachmentCapabilityByTask,
                  [taskId]: capability,
                },
                attachmentDropRetryByTask: {
                  ...state.attachmentDropRetryByTask,
                  [taskId]: undefined,
                },
              }));
              if (renewOffer)
                return get()
                  .loadRuntime()
                  .then(() => undefined);
            })
            .finally(() => {
              if (attachmentCapabilityRequests.get(taskId) === request)
                attachmentCapabilityRequests.delete(taskId);
            });
        }
        const [, attachments] = await Promise.all([capabilityRead, api.listDraft(taskId)]);
        if (get().attachmentRequestRevisionByTask[taskId] !== revision) return;
        // A read can have captured drafts before Main moved them to the accepted message.
        // Re-read rather than adopting that snapshot or dropping unsent concurrent attachments.
        if ((get().attachmentAcceptanceRevisionByTask[taskId] ?? 0) !== acceptanceRevision)
          return get().refreshDraftAttachments(taskId, readCapability);
        set((state) => {
          const recovery = state.attachmentReconciliationByTask[taskId];
          const reconciled =
            recovery !== undefined &&
            recovery.minimumRequestRevision === mutationRevision &&
            revision >= recovery.minimumRequestRevision;
          return {
            draftAttachmentsByTask: { ...state.draftAttachmentsByTask, [taskId]: attachments },
            attachmentReconciliationByTask: reconciled
              ? { ...state.attachmentReconciliationByTask, [taskId]: undefined }
              : state.attachmentReconciliationByTask,
            attachmentErrorByTask: {
              ...state.attachmentErrorByTask,
              [taskId]: reconciled ? recovery.mutationError : undefined,
            },
          };
        });
      } catch (error) {
        if (get().attachmentRequestRevisionByTask[taskId] !== revision) return;
        if ((get().attachmentAcceptanceRevisionByTask[taskId] ?? 0) !== acceptanceRevision)
          return get().refreshDraftAttachments(taskId, readCapability);
        set((state) => {
          const recovery = state.attachmentReconciliationByTask[taskId];
          return {
            attachmentErrorByTask: {
              ...state.attachmentErrorByTask,
              [taskId]: describeError(error),
            },
            attachmentReconciliationByTask:
              recovery?.minimumRequestRevision === mutationRevision && recovery !== undefined
                ? {
                    ...state.attachmentReconciliationByTask,
                    [taskId]: { ...recovery, status: 'error' },
                  }
                : state.attachmentReconciliationByTask,
          };
        });
      }
    },

    async pickDraftAttachment(taskId: string) {
      const api = window.sprintCoder?.attachments;
      if (!api || attachmentDraftIsUnresolved(get(), taskId)) return;
      set((state) => ({
        attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: true },
        attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: undefined },
      }));
      try {
        const picked = await api.pick(taskId);
        set((state) => ({
          attachmentAnnouncementByTask: {
            ...state.attachmentAnnouncementByTask,
            [taskId]:
              picked === null
                ? '画像の選択をキャンセルしました'
                : `${picked.fileName}を追加しました`,
          },
        }));
        if (picked !== null) await reconcileAttachmentMutation(taskId);
        else
          set((state) => ({
            attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: false },
          }));
      } catch (error) {
        await reconcileAttachmentMutation(taskId, describeError(error));
      }
    },

    setAttachmentError(taskId: string, message: string | undefined) {
      set((state) => ({
        attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: message },
      }));
    },

    async receiveAttachmentDrop(event: ImageAttachmentDropEvent) {
      const { taskId, operationId } = event;
      if (event.phase === 'start') {
        set((state) => ({
          attachmentDropByTask: {
            ...state.attachmentDropByTask,
            [taskId]: {
              operationId,
              selectionIdentity: state.attachmentCapabilityByTask[taskId]?.selectionIdentity,
            },
          },
          attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: undefined },
        }));
        return;
      }
      const state = get();
      const pending = state.attachmentDropByTask[taskId];
      if (pending?.operationId !== operationId) return;
      await reconcileAttachmentMutation(taskId, event.rejected.join(' / ') || undefined, {
        added: event.added,
        refreshCapability:
          event.refreshCapability === true &&
          pending.selectionIdentity === state.attachmentCapabilityByTask[taskId]?.selectionIdentity,
      });
    },

    async pasteDraftAttachment(taskId: string) {
      const api = window.sprintCoder?.attachments;
      if (typeof api?.paste !== 'function' || attachmentDraftIsUnresolved(get(), taskId)) return;
      set((state) => ({
        attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: true },
        attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: undefined },
      }));
      try {
        const pasted = await api.paste(taskId);
        set((state) => ({
          attachmentAnnouncementByTask: {
            ...state.attachmentAnnouncementByTask,
            [taskId]:
              pasted === null
                ? 'クリップボードに画像がありません'
                : `${pasted.fileName}を貼り付けました`,
          },
        }));
        if (pasted !== null) await reconcileAttachmentMutation(taskId);
        else
          set((state) => ({
            attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: false },
          }));
      } catch (error) {
        await reconcileAttachmentMutation(taskId, describeError(error));
      }
    },

    async removeDraftAttachment(taskId: string, attachmentId: string) {
      const api = window.sprintCoder?.attachments;
      if (!api || attachmentDraftIsUnresolved(get(), taskId)) return false;
      set((state) => ({
        attachmentBusyByTask: { ...state.attachmentBusyByTask, [taskId]: true },
        attachmentErrorByTask: { ...state.attachmentErrorByTask, [taskId]: undefined },
      }));
      try {
        const fileName = get().draftAttachmentsByTask[taskId]?.find(
          ({ id }) => id === attachmentId,
        )?.fileName;
        await api.remove({ taskId, attachmentId });
        set((state) => ({
          attachmentAnnouncementByTask: {
            ...state.attachmentAnnouncementByTask,
            [taskId]: `${fileName ?? '画像'}を削除しました`,
          },
        }));
        await reconcileAttachmentMutation(taskId);
        return true;
      } catch (error) {
        await reconcileAttachmentMutation(taskId, describeError(error));
        return false;
      }
    },

    async loadSkills() {
      if (!window.sprintCoder || typeof window.sprintCoder.skills?.list !== 'function') return;
      try {
        const request = ++skillCatalogRequest;
        const taskId = get().selectedTaskId;
        const catalog = await window.sprintCoder.skills.list(taskId ?? undefined);
        if (get().selectedTaskId !== taskId || request !== skillCatalogRequest) return;
        if (get().skillCatalogTaskId === taskId && get().skillCatalogRevision === catalog.revision)
          return;
        set({
          skillCatalog: catalog.items,
          skillCatalogRevision: catalog.revision,
          skillCatalogTaskId: taskId,
        });
      } catch {
        // Skills are additive. Chat remains usable when the catalog cannot be loaded.
      }
    },

    refreshSkillSelection(taskId: string) {
      return restoreSkillSelection(taskId, apply, get);
    },

    async setSkillSelection(taskId: string, skills: TurnSkillSelection[]) {
      const previous = get().skillSelectionByTask[taskId];
      const api = window.sprintCoder?.skills;
      if (
        previous === undefined &&
        skills.length > 0 &&
        typeof api?.getDraftSelection === 'function'
      ) {
        const ready = await get().refreshSkillSelection(taskId);
        if (get().selectedTaskId === taskId) {
          get().showToast(
            ready
              ? '保存済みの Skill を読み込みました。追加する Skill を選び直してください。'
              : 'Skill の選択を読み込めませんでした。もう一度お試しください。',
          );
        }
        return;
      }
      const revision = (get().skillSelectionRevisionByTask[taskId] ?? 0) + 1;
      const selection = skills.map(({ kind, ref }) => ({ kind, ref }));
      skillSelectionReads.delete(taskId);
      set((state) => ({
        skillSelectionByTask: { ...state.skillSelectionByTask, [taskId]: selection },
        skillSelectionRevisionByTask: { ...state.skillSelectionRevisionByTask, [taskId]: revision },
        skillSelectionLoadingByTask: { ...state.skillSelectionLoadingByTask, [taskId]: false },
      }));
      if (typeof api?.setDraftSelection !== 'function') return;

      // Serialize writes per Task so a slower write cannot land after a newer explicit choice.
      const saves = skillSelectionWrites.get(taskId) ?? {
        tail: Promise.resolve(),
        committed: previous,
      };
      const write = saves.tail.then(async () => {
        try {
          await api.setDraftSelection(taskId, selection);
          saves.committed = selection;
        } catch (error) {
          if (get().skillSelectionRevisionByTask[taskId] !== revision) return;
          if (saves.committed === undefined && typeof api.getDraftSelection === 'function') {
            try {
              saves.committed = await api.getDraftSelection(taskId);
            } catch {
              // Keep the choice unresolved so a future Task selection can load it again.
            }
          }
          if (get().skillSelectionRevisionByTask[taskId] !== revision) return;
          set((state) => ({
            skillSelectionByTask: { ...state.skillSelectionByTask, [taskId]: saves.committed },
            error: describeError(error),
          }));
        }
      });
      saves.tail = write;
      skillSelectionWrites.set(taskId, saves);
      await write;
      if (saves.tail === write) skillSelectionWrites.delete(taskId);
    },

    async startTurn(
      taskId: string,
      text: string,
      skills,
      attachmentIds = [],
      officialPersistentToken,
      withModelId = false,
      withWebSearch = false,
      source,
    ) {
      const advice = source === 'advice';
      const unavailable = advice ? 'メインの状態が変わりました。送信先を確認してください。' : null;
      if (!text.trim() || !window.sprintCoder) return unavailable;
      const busy = () => get().supplementByTask[taskId] || get().webSearchByTask[taskId];
      if (busy() || (advice && get().sendingByTask[taskId])) return unavailable;
      const separate = withModelId || withWebSearch;
      const attemptKey = withWebSearch ? 'webSearchByTask' : 'supplementByTask';
      const token = get().persistentToken;
      const submittedSelection = separate ? get().modelPicker.selection : null;
      const submittedRevision = get().draftRevisionByTask[taskId] ?? 0;
      const selectionRead = advice ? null : skillSelectionBeforeSend(taskId);
      if (selectionRead && !(await selectionRead)) return 'Skill の選択を読み込めませんでした';
      if (!advice && attachmentDraftIsUnresolved(get(), taskId))
        return '画像の準備が完了してから送信してください';
      if (notifyPendingPermissionChange(get(), taskId)) return unavailable;
      const selectedSkills = [...(skills ?? get().skillSelectionByTask[taskId] ?? [])];
      const selectedAttachmentIds = [...attachmentIds];
      const draftsById = new Map(
        (get().draftAttachmentsByTask[taskId] ?? []).map((attachment) => [
          attachment.id,
          attachment,
        ]),
      );
      const selectedAttachments = selectedAttachmentIds.flatMap((id) => {
        const attachment = draftsById.get(id);
        return attachment === undefined ? [] : [attachment];
      });
      const turn = get().turnByTask[taskId];
      if (turn && (turn.status === 'running' || turn.status === 'canceling')) return unavailable;
      const ownsDraft = !advice && (get().draftRevisionByTask[taskId] ?? 0) === submittedRevision;
      if (
        token !== get().persistentToken ||
        (officialPersistentToken !== undefined &&
          (token !== null ||
            get().selectedTaskId !== taskId ||
            get().runtime.officialPersistentOffer?.taskId !== taskId ||
            get().runtime.officialPersistentOffer?.token !== officialPersistentToken ||
            (get().runtime.officialPersistentOffer?.expiresAtMs ?? 0) <= Date.now() ||
            get().runtime.officialPersistentOffer?.connectionId !==
              get().modelPicker.selection?.connectionId ||
            get().modelPicker.taskId !== taskId ||
            get().modelPicker.selection?.requestedProvider !== 'openai' ||
            get().modelPicker.selection?.requestedModel !== 'gpt-6.3-astra' ||
            selectedAttachmentIds.length > 0)) ||
        (token &&
          (get().runtime.persistentOffer?.taskId !== taskId ||
            get().runtime.persistentOffer?.token !== token ||
            get().selectedTaskId !== taskId))
      )
        return '持続モードの設定が変わったため、送信しませんでした。再選択してください。';
      if (busy()) return unavailable;
      if (withWebSearch && (withModelId || token || officialPersistentToken))
        return 'Web検索は選択IDの補足や持続モードと併用できません。';
      if (withModelId && (token || officialPersistentToken))
        return '持続モードでは選択IDを添えられません。';
      if (token)
        set({ persistentToken: null, runtime: { ...get().runtime, persistentOffer: undefined } });
      const clearedRevision = submittedRevision + 1;

      if (separate) {
        const api = withWebSearch
          ? window.sprintCoder.webSearch
          : window.sprintCoder.modelSupplement;
        const unavailable = withWebSearch
          ? 'Web検索を利用できないため、送信を中止しました。'
          : '選択IDを添えられないため、送信を中止しました。';
        if (
          !(withWebSearch ? LOCAL_WEB_SEARCH_ENABLED : MODEL_SUPPLEMENT_ENABLED) ||
          !api?.start ||
          (withWebSearch && !api.cancel) ||
          selectedSkills.length ||
          selectedAttachmentIds.length
        )
          return unavailable;
        const state = get();
        const selection = submittedSelection;
        const searchAllowed = () => {
          const task = get().tasks.find((t) => t.id === taskId);
          return (
            !task?.goal &&
            !task?.goalState &&
            !task?.archived &&
            !get().permissionChangeByTask[taskId] &&
            !get().persistentToken &&
            get().modelPicker.taskId === taskId
          );
        };
        const generation = taskSelectionGeneration;
        const current = () =>
          generation === taskSelectionGeneration &&
          (!withWebSearch || searchAllowed()) &&
          get().selectedTaskId === taskId &&
          (get().draftRevisionByTask[taskId] ?? 0) === submittedRevision &&
          get().draftByTask[taskId] === text &&
          get().modelPicker.selection === selection &&
          !get().projectSwitchingByTask[taskId] &&
          !get().draftAttachmentsByTask[taskId]?.length &&
          !get().skillSelectionByTask[taskId]?.length;
        if (state.sendingByTask[taskId] || !current())
          return '入力または選択が変わりました。送信内容を確認してください。';
        if (
          selection?.connectionId &&
          !selection.connectionId.startsWith('builtin:') &&
          selection.requestedModel &&
          state.modelPicker.taskId === taskId
        ) {
          const attempt = crypto.randomUUID();
          const emptyTask = withWebSearch
            ? state.tasks.find((task) => task.id === taskId && task.hasConversation === false)
            : undefined;
          const pendingTask = emptyTask && { ...emptyTask, hasConversation: true };
          let searchRequested = false;
          let searchRecorded = false;
          set({
            contextInput: withWebSearch ? null : { taskId, sendId: attempt, rounds: new Map() },
          });
          cancelDraftSave(taskId);
          set((s) => ({
            // Keep the first search reachable from the sidebar while Main awaits approval.
            ...(pendingTask && {
              tasks: s.tasks.map((task) => (task === emptyTask ? pendingTask : task)),
            }),
            sendingByTask: { ...s.sendingByTask, [taskId]: true },
            [attemptKey]: {
              ...s[attemptKey],
              [taskId]: { attempt, stopping: false, requested: false },
            },
          }));
          let invalid = false;
          let started = false;
          const unsubscribeStart = withWebSearch
            ? undefined
            : window.sprintCoder.contextInput?.subscribe((event) => {
                if (
                  event.type === 'start' &&
                  event.taskId === taskId &&
                  event.supplementAttempt === attempt
                )
                  started = true;
              });
          const unsubscribe = useAppStore.subscribe(() => {
            const active = get()[attemptKey][taskId];
            if (invalid || started) return;
            if (active?.attempt === attempt && !active.stopping && current()) return;
            invalid = true;
            if (active?.attempt === attempt && active.requested && !active.stopping)
              void api.cancel({ taskId, attempt, beforeStartOnly: true }).catch(() => {
                if (get()[attemptKey][taskId]?.attempt === attempt)
                  set({ error: '停止を確認できません。もう一度停止してください。' });
              });
          });
          try {
            // Drain any preceding draft write before accepting this exact text.
            await window.sprintCoder.tasks.setDraft(taskId, text);
            if (invalid || !current()) return '選択が変わったため送信を中止しました。';
            set((s) => ({
              [attemptKey]: {
                ...s[attemptKey],
                [taskId]: { attempt, stopping: false, requested: true },
              },
            }));
            if (invalid) return '送信を中止しました。';
            searchRequested = withWebSearch;
            const result = await api.start({
              taskId,
              text,
              connectionId: selection.connectionId,
              modelId: selection.requestedModel,
              generation,
              attempt,
            });
            unsubscribe();
            if (result === 'blocked' || (withWebSearch && result === 'ordinary'))
              return withWebSearch
                ? 'Web検索を実行できませんでした。履歴と設定を確認してください。'
                : '送信を中止しました。';
            if (result !== 'ordinary') {
              searchRecorded = withWebSearch;
              const accepted = typeof result === 'object' ? result.completed : undefined;
              const consumeDraft = !withWebSearch || !!accepted || result === 'search_only';
              set((s) => ({
                ...(s.contextInput?.sendId === attempt
                  ? {
                      contextInput:
                        accepted && !invalid && current()
                          ? { ...s.contextInput, accepted, result: accepted }
                          : null,
                    }
                  : {}),
                tasks: s.tasks.map((task) =>
                  task.id === taskId ? { ...task, hasConversation: true } : task,
                ),
                ...(consumeDraft &&
                (s.draftRevisionByTask[taskId] ?? 0) === submittedRevision &&
                s.draftByTask[taskId] === text
                  ? clearSubmittedDraft(s, taskId, clearedRevision)
                  : {}),
              }));
              if (withWebSearch) {
                // Main already cleared the submitted draft atomically. Flush only a pending edit.
                const draft = get().draftByTask[taskId];
                if (cancelDraftSave(taskId) && draft !== undefined)
                  await window.sprintCoder.tasks.setDraft(taskId, draft);
                return null;
              }
              return accepted
                ? null
                : result === 'canceled'
                  ? '回答を停止しました。'
                  : '回答が途中で終了しました。';
            }
            if (started || invalid || !current()) return '選択が変わったため送信を中止しました。';
          } catch {
            return '送信結果を確認できません。履歴を確認してください。';
          } finally {
            unsubscribe();
            unsubscribeStart?.();
            // A declined approval has history. A refusal before Main starts does not.
            if (pendingTask && searchRequested && !searchRecorded) {
              const rows = await window.sprintCoder.webSearch
                ?.history?.(taskId)
                .catch(() => undefined);
              searchRecorded = rows?.length !== 0;
            }
            set((s) =>
              s[attemptKey][taskId]?.attempt !== attempt
                ? {}
                : {
                    ...(emptyTask &&
                      !searchRecorded && {
                        tasks: s.tasks.map((task) => (task === pendingTask ? emptyTask : task)),
                      }),
                    [attemptKey]: { ...s[attemptKey], [taskId]: undefined },
                    sendingByTask: { ...s.sendingByTask, [taskId]: false },
                    ...(s.contextInput?.sendId === attempt && !s.contextInput.accepted
                      ? { contextInput: null }
                      : {}),
                  },
            );
          }
        } else return unavailable;
      }
      const optimisticId = `pending-msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const optimisticMessage: ChatMessage = {
        id: optimisticId,
        taskId,
        turnId: null,
        author: 'user',
        content: text,
        attachments: selectedAttachments,
        createdAt: new Date().toISOString(),
      };
      set((state) => ({
        messagesByTask: {
          ...state.messagesByTask,
          [taskId]: [...(state.messagesByTask[taskId] ?? []), optimisticMessage],
        },
        contextInput:
          pendingAttachmentSelectionChanges.has(taskId) || state.selectedTaskId !== taskId
            ? null
            : { taskId, sendId: optimisticId, rounds: new Map() },
        pendingOptimisticIdByTask: { ...state.pendingOptimisticIdByTask, [taskId]: optimisticId },
        sendingByTask: { ...state.sendingByTask, [taskId]: true },
        ...(ownsDraft ? clearSubmittedDraft(state, taskId, clearedRevision) : {}),
      }));
      if (ownsDraft) persistDraftDebounced(taskId, '');

      const officialOffer = get().runtime.officialPersistentOffer;
      try {
        const result = await window.sprintCoder.turns.start({
          ...(token ? { persistentToken: token } : {}),
          taskId,
          text,
          ...(officialPersistentToken ? { officialPersistentToken } : {}),
          skills: selectedSkills,
          attachmentIds: selectedAttachmentIds,
          attachmentSelectionIdentity:
            selectedAttachmentIds.length === 0
              ? null
              : (get().attachmentCapabilityByTask[taskId]?.selectionIdentity ?? null),
        });
        // turn.accepted event (delivered via subscription) reconciles the optimistic message.
        // A DB Task exists before this point so per-Task settings have a stable id, but it becomes
        // conversation history only after this acceptance succeeds. `renamedTask` is present only
        // when the first message also produced an automatic title (issue #4).
        const renamed = result?.renamedTask;
        set((state) => ({
          ...(state.contextInput?.sendId === optimisticId
            ? {
                contextInput:
                  result?.turnId &&
                  (!state.contextInput.accepted || state.contextInput.accepted === result.turnId)
                    ? {
                        ...state.contextInput,
                        result: result.turnId,
                        rounds: new Map(
                          [...state.contextInput.rounds].filter(([id]) => id === result.turnId),
                        ),
                      }
                    : null,
              }
            : {}),
          // The accepted event may have been published while another Task was selected.
          ...(selectedAttachmentIds.length === 0
            ? {}
            : {
                attachmentAcceptanceRevisionByTask: {
                  ...state.attachmentAcceptanceRevisionByTask,
                  [taskId]: (state.attachmentAcceptanceRevisionByTask[taskId] ?? 0) + 1,
                },
                draftAttachmentsByTask: {
                  ...state.draftAttachmentsByTask,
                  [taskId]: removeAcceptedAttachmentDrafts(
                    state.draftAttachmentsByTask[taskId] ?? [],
                    selectedAttachments,
                  ),
                },
              }),
          sendingByTask:
            state.pendingOptimisticIdByTask[taskId] === optimisticId
              ? { ...state.sendingByTask, [taskId]: false }
              : state.sendingByTask,
          tasks: state.tasks.map((task) =>
            task.id === taskId
              ? {
                  ...(renamed ?? task),
                  hasConversation: true,
                }
              : task,
          ),
        }));
      } catch (err) {
        const code = errorCode(err);
        if (get().contextInput?.sendId === optimisticId) set({ contextInput: null });
        const message = code === 'TURN_ACTIVE' ? unavailable : describeError(err);
        // Main consumes the offer even when an ordinary start fails before turn.accepted.
        // Never replace a newer offer or refresh a different Task after a late rejection.
        const current = get();
        if (
          !token &&
          officialOffer?.taskId === taskId &&
          current.runtime.officialPersistentOffer === officialOffer &&
          current.selectedTaskId === taskId &&
          current.modelPicker.taskId === taskId &&
          current.modelPicker.selection?.connectionId === officialOffer.connectionId &&
          current.persistentToken === null
        ) {
          set({ runtime: { ...current.runtime, officialPersistentOffer: undefined } });
          void get().loadRuntime();
        }
        let restoredDraft = false;
        set((state) => {
          restoredDraft = ownsDraft && state.draftRevisionByTask[taskId] === clearedRevision;
          return {
            messagesByTask: {
              ...state.messagesByTask,
              [taskId]: (state.messagesByTask[taskId] ?? []).filter((m) => m.id !== optimisticId),
            },
            pendingOptimisticIdByTask: { ...state.pendingOptimisticIdByTask, [taskId]: undefined },
            sendingByTask: { ...state.sendingByTask, [taskId]: false },
            draftByTask: restoredDraft
              ? { ...state.draftByTask, [taskId]: text }
              : state.draftByTask,
            draftRevisionByTask: restoredDraft
              ? { ...state.draftRevisionByTask, [taskId]: clearedRevision + 1 }
              : state.draftRevisionByTask,
            error: message,
          };
        });
        if (restoredDraft) persistDraftDebounced(taskId, text);
        if (!advice && code === 'TURN_ACTIVE') {
          get().showToast('すでに実行中です。もう一度送信するとキューに追加されます');
        }
        return message;
      } finally {
        // Issue the next offer only after the image probe has settled, never against its old generation.
        if (selectedAttachmentIds.length > 0) {
          const refresh = get().refreshDraftAttachments(taskId);
          if (token) await refresh;
        }
        if (token && get().selectedTaskId === taskId) void get().loadRuntime();
      }
      return null;
    },

    async queueMessage(taskId: string, text: string, skills, source) {
      if (
        !text.trim() ||
        !window.sprintCoder ||
        typeof window.sprintCoder.turns.queue !== 'function'
      )
        return false;
      const submittedRevision = get().draftRevisionByTask[taskId] ?? 0;
      const selectionRead = source ? null : skillSelectionBeforeSend(taskId);
      if (selectionRead && !(await selectionRead)) return false;
      if (notifyPendingPermissionChange(get(), taskId)) return false;
      const selectedSkills = [...(skills ?? get().skillSelectionByTask[taskId] ?? [])];
      const ownsDraft = !source && (get().draftRevisionByTask[taskId] ?? 0) === submittedRevision;
      const draftRevision = submittedRevision + 1;
      if (ownsDraft) {
        set((state) => clearSubmittedDraft(state, taskId, draftRevision));
        persistDraftDebounced(taskId, '');
      }
      try {
        await window.sprintCoder.turns.queue({ taskId, text, skills: selectedSkills });
        // queue.changed (delivered via subscription) reconciles the compact queued list.
        return true;
      } catch (err) {
        let restoredDraft = false;
        set((state) => {
          restoredDraft = ownsDraft && state.draftRevisionByTask[taskId] === draftRevision;
          return {
            draftByTask: restoredDraft
              ? { ...state.draftByTask, [taskId]: text }
              : state.draftByTask,
            draftRevisionByTask: restoredDraft
              ? { ...state.draftRevisionByTask, [taskId]: draftRevision + 1 }
              : state.draftRevisionByTask,
            error: describeError(err),
          };
        });
        if (restoredDraft) persistDraftDebounced(taskId, text);
        return false;
      }
    },

    async steerMessage(taskId: string, text: string, expectedTurnId: string) {
      if (
        !text.trim() ||
        !window.sprintCoder ||
        typeof window.sprintCoder.turns.steer !== 'function'
      )
        return;
      if (notifyPendingPermissionChange(get(), taskId)) return;
      set((state) => ({
        draftByTask: { ...state.draftByTask, [taskId]: '' },
        draftRevisionByTask: {
          ...state.draftRevisionByTask,
          [taskId]: (state.draftRevisionByTask[taskId] ?? 0) + 1,
        },
        goalDraftRecoveryRevisionByTask: {
          ...state.goalDraftRecoveryRevisionByTask,
          [taskId]: undefined,
        },
      }));
      persistDraftDebounced(taskId, '');
      try {
        await window.sprintCoder.turns.steer({ taskId, text, expectedTurnId });
      } catch (err) {
        const code = errorCode(err);
        let restoredDraft = false;
        set((state) => {
          restoredDraft = (state.draftByTask[taskId] ?? '') === '';
          return {
            draftByTask: restoredDraft
              ? { ...state.draftByTask, [taskId]: text }
              : state.draftByTask,
            error:
              code === 'STEER_STALE' || code === 'STEER_UNSUPPORTED'
                ? state.error
                : describeError(err),
          };
        });
        if (restoredDraft) persistDraftDebounced(taskId, text);
        if (code === 'STEER_STALE') {
          get().showToast('Turnが切り替わったため送信し直してください');
        } else if (code === 'STEER_UNSUPPORTED') {
          get().showToast(
            '選択中のruntimeでは実行中の追加指示に対応していません。キュー追加を使ってください',
          );
        }
      }
    },

    async stopAndSend(taskId: string, text: string, skills, source) {
      if (
        !text.trim() ||
        !window.sprintCoder ||
        typeof window.sprintCoder.turns.stopAndSend !== 'function'
      )
        return { completed: false, draftRestored: false };
      const submittedRevision = get().draftRevisionByTask[taskId] ?? 0;
      const selectionRead = source ? null : skillSelectionBeforeSend(taskId);
      if (selectionRead && !(await selectionRead))
        return { completed: false, draftRestored: false };
      if (notifyPendingPermissionChange(get(), taskId))
        return { completed: false, draftRestored: false };
      const selectedSkills = [...(skills ?? get().skillSelectionByTask[taskId] ?? [])];
      const activeTurn = get().turnByTask[taskId];
      const ownsDraft = !source && (get().draftRevisionByTask[taskId] ?? 0) === submittedRevision;
      const draftRevision = submittedRevision + 1;
      set((state) => ({
        ...(ownsDraft ? clearSubmittedDraft(state, taskId, draftRevision) : {}),
        ...(state.selectedTaskId === taskId &&
          activeTurn?.status === 'running' && {
            stageAnnouncement: STOPPING_ANNOUNCEMENT,
          }),
        turnByTask:
          activeTurn?.status === 'running'
            ? {
                ...state.turnByTask,
                [taskId]: { ...activeTurn, status: 'canceling' },
              }
            : state.turnByTask,
      }));
      if (ownsDraft) persistDraftDebounced(taskId, '');
      try {
        if (get().contextInput?.taskId === taskId) set({ contextInput: null });
        await window.sprintCoder.turns.stopAndSend({
          taskId,
          text,
          skills: selectedSkills,
        });
        return { completed: true, draftRestored: false };
      } catch (err) {
        let restoredDraft = false;
        set((state) => {
          restoredDraft = ownsDraft && state.draftRevisionByTask[taskId] === draftRevision;
          const currentTurn = state.turnByTask[taskId];
          const restoreTurn =
            activeTurn?.status === 'running' &&
            currentTurn?.turnId === activeTurn.turnId &&
            currentTurn.status === 'canceling';
          return {
            draftByTask: restoredDraft
              ? { ...state.draftByTask, [taskId]: text }
              : state.draftByTask,
            draftRevisionByTask: restoredDraft
              ? { ...state.draftRevisionByTask, [taskId]: draftRevision + 1 }
              : state.draftRevisionByTask,
            turnByTask: restoreTurn
              ? {
                  ...state.turnByTask,
                  [taskId]: { ...currentTurn, status: 'running' },
                }
              : state.turnByTask,
            ...(restoreTurn &&
              state.selectedTaskId === taskId && {
                stageAnnouncement: runningAnnouncement(
                  { ...currentTurn, status: 'running' },
                  state.commandsByTask[taskId],
                ),
              }),
            error: describeError(err),
          };
        });
        if (restoredDraft) persistDraftDebounced(taskId, text);
        return { completed: false, draftRestored: restoredDraft };
      }
    },

    async cancelActiveTurn(taskId: string, startNextQueued = true) {
      const turn = get().turnByTask[taskId];
      if (!turn || turn.status !== 'running' || !window.sprintCoder) return false;
      set((state) => ({
        ...(state.contextInput?.taskId === taskId ? { contextInput: null } : {}),
        turnByTask: { ...state.turnByTask, [taskId]: { ...turn, status: 'canceling' } },
        ...(state.selectedTaskId === taskId && { stageAnnouncement: STOPPING_ANNOUNCEMENT }),
      }));
      try {
        await window.sprintCoder.turns.cancel({
          taskId,
          turnId: turn.turnId,
          ...(startNextQueued ? {} : { startNextQueued: false }),
        });
        // turn.completed(state:'canceled') will arrive via subscription and finalize.
        return true;
      } catch (err) {
        set((state) => {
          const current = state.turnByTask[taskId];
          const shouldRestore = current?.turnId === turn.turnId && current.status === 'canceling';
          return {
            turnByTask: shouldRestore
              ? {
                  ...state.turnByTask,
                  [taskId]: { ...current, status: 'running' },
                }
              : state.turnByTask,
            ...(shouldRestore &&
              state.selectedTaskId === taskId && {
                stageAnnouncement: runningAnnouncement(
                  { ...current, status: 'running' },
                  state.commandsByTask[taskId],
                ),
              }),
            error: describeError(err),
          };
        });
        return false;
      }
    },

    showToast(message: string) {
      const id = Date.now();
      set({ toast: { id, message } });
      window.setTimeout(() => {
        if (get().toast?.id === id) set({ toast: null });
      }, 4000);
    },

    dismissToast() {
      set({ toast: null });
    },

    dismissError() {
      set({ error: null });
    },
  };
});

function errorCode(err: unknown): string | undefined {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}

/**
 * A Task returned by a rename, pin or archive carries no activity snapshot (Main sends that with
 * `tasks:updated`), so the one already held is kept rather than read as "nothing moves".
 */
function keepTaskActivity(updated: TaskSummary, previous: TaskSummary): TaskSummary {
  return {
    ...updated,
    ...(updated.activeTurnId === undefined && previous.activeTurnId !== undefined
      ? { activeTurnId: previous.activeTurnId }
      : {}),
    ...(updated.runningWork === undefined && previous.runningWork !== undefined
      ? { runningWork: previous.runningWork }
      : {}),
  };
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  const publicError = publicErrorSchema.safeParse(err);
  return publicError.success ? publicError.data.userMessage : String(err);
}
