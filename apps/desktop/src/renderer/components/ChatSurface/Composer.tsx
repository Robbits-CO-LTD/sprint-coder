import {
  LOCAL_WEB_SEARCH_ENABLED,
  MODEL_SUPPLEMENT_ENABLED,
  type WebSearchEligibility,
} from '@sprint-coder/contracts';
import { localSkillRequest } from '../../../local-skill-request';
import { providerSkillGroups, skillRuntimeForConnection } from './skill-runtime';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ClipboardEvent, DragEvent, KeyboardEvent, RefObject } from 'react';
import type { GoalSummary, SkillCatalogItem, TurnSkillSelection } from '@sprint-coder/contracts';
import {
  IMAGE_ATTACHMENT_MAX_COUNT,
  IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  taskHasRunningWork,
} from '@sprint-coder/contracts';
import {
  attachmentDraftIsUnresolved,
  PERMISSION_CHANGE_PENDING_MESSAGE,
  useAppStore,
} from '../../store/appStore';
import type { RuntimeState } from '../../store/appStore';
import { ContextBar, PermissionChip, useLocalPreviewTarget } from './ContextBar';
import { ChatContinuation } from './ChatContinuation';
import {
  offersAutoContinue,
  TeamAutoContinueNotice,
  useTeamAutoContinue,
} from './TeamAutoContinueNotice';
import { ResumeImagesNotice, ResumeTurn } from './ResumeTurn';
import {
  ArrowUp,
  Search,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Square,
  Target,
  Trash,
  X,
} from '../icons';
import { ComposerMenu } from './ComposerMenu';
import { ModelPickerV2 } from '../ModelPickerV2';
import { isModelPickerV2Active } from '../../lib/model-picker-parity';
import { requestOpenProviderSettings } from '../../lib/settings-navigation';
import { IMAGEGEN_PREFIX } from './imagegen';
import {
  githubInputTemplate,
  GITHUB_PUSH_INPUT_EXAMPLE,
  isGithubIssueDraftRequest,
  parseGithubChatInput,
} from '../../../github-issue-request';
import type { ComposerMenuItem } from './ComposerMenu';
import { SlashCommandMenu, type SlashMenuItem } from './SlashCommandMenu';
import { openSideChat, runSideCommand } from '../SideChat/actions';
import {
  filterSlashCommands,
  sideQuestion,
  inheritedProjectForNewTask,
  removeSlashToken,
  shouldOpenTeamCanvas,
  SLASH_COMMANDS,
  slashTokenAtCursor,
  type SlashCommand,
  type SlashCommandId,
} from './slash-commands';
import {
  hasUnselectedSkillMention,
  mentionText,
  skillMentions,
  typedSkillAlias,
} from './skill-mentions';
import {
  buildSkillSearchIndex,
  filterSkillSearchIndex,
  matchesSkillSelection,
  skillAdditionUnavailable,
  skillUnavailable,
} from './skill-picker';
import { useTaskBoundary } from '../TaskBoundary';
// Shared with the preload bridge, which arms the clipboard read from the same predicate — the two
// must agree on what an image paste is.
import { clipboardCarriesImage } from '../../../clipboard-image-paste';
// Shared with the settings dialog (issue #5) so the same option can never be named two ways.
import {
  EFFORT_DESC,
  EFFORT_LABEL,
  EFFORT_LEVELS,
  RUNTIME_DESC,
  RUNTIME_KINDS,
  RUNTIME_LABEL,
  runtimeCliFoundOf,
  runtimeReadinessHint,
  runtimeReadinessOf,
} from '../../lib/runtime-labels';
import type {
  ClaudeEffort,
  ImageAttachmentMetadata,
  QueuedInput,
  RuntimeKind,
} from '../../types/sprint-coder';

const EMPTY_SKILL_SELECTION: readonly TurnSkillSelection[] = [];
const EMPTY_SKILL_CATALOG: readonly SkillCatalogItem[] = [];
const SKILL_SELECTION_LOADING_MESSAGE = '選択済みのSkillを読み込み中です';

export type ComposerActionKind = 'send' | 'queue' | 'cancel';

export function composerSubmitShortcut(input: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
}): 'submit' | 'none' {
  return input.key === 'Enter' && !input.shiftKey && !input.isComposing ? 'submit' : 'none';
}

export function composerMessageText(raw: string, imageRequested: boolean): string {
  // A blank line preserves an indented Markdown block at the start of the original request.
  return imageRequested ? `${IMAGEGEN_PREFIX}\n\n${raw}` : raw;
}

export function imageRequestFailureRecovery(input: {
  currentDraft: string;
  rawDraft: string;
  imageRequested: boolean;
  draftRestored: boolean;
  imageModeUnchanged: boolean;
}): { draft: string; rearm: boolean } {
  return input.imageRequested && input.draftRestored && input.imageModeUnchanged
    ? { draft: input.rawDraft, rearm: true }
    : { draft: input.currentDraft, rearm: false };
}

export type ComposerActionPolicy = Readonly<{
  queueAvailable: boolean;
  primary: Readonly<{
    kind: ComposerActionKind;
    label: string;
    title: string;
    disabled: boolean;
    busy: boolean;
  }>;
  interrupt: Readonly<{
    visible: boolean;
    label: string;
    title: string;
    disabled: boolean;
  }>;
}>;

export function composerActionPolicy(input: {
  turnStatus: 'idle' | 'running' | 'canceling';
  hasDraft: boolean;
  canQueue: boolean;
  canStopAndSend: boolean;
  canCancel: boolean;
  actionPending: boolean;
  sendBlocked: boolean;
  supplement?: { stopping: boolean } | undefined;
  webSearch?: { stopping: boolean } | undefined;
}): ComposerActionPolicy {
  const separate = input.webSearch ?? input.supplement;
  if (separate)
    return composerActionPolicy({
      turnStatus: separate.stopping ? 'canceling' : 'running',
      canCancel: true,
      canQueue: false,
      canStopAndSend: false,
      hasDraft: false,
      actionPending: false,
      sendBlocked: true,
    });
  const canceling = input.turnStatus === 'canceling';
  const running = input.turnStatus === 'running';
  const queueAvailable = running && input.canQueue && !input.sendBlocked && !input.actionPending;
  const unavailableSuffix = '（この環境では利用できません）';
  const interruptVisible = input.turnStatus !== 'idle' && input.hasDraft;

  if (canceling || (running && !input.hasDraft)) {
    const unavailable = !input.canCancel;
    return {
      queueAvailable,
      primary: {
        kind: 'cancel',
        label: unavailable ? `実行を停止${unavailableSuffix}` : '実行を停止',
        title: canceling
          ? '実行を停止しています'
          : unavailable
            ? 'この環境では実行を停止できません'
            : '実行を停止',
        disabled: canceling || input.actionPending || unavailable,
        busy: canceling || input.actionPending,
      },
      interrupt: {
        visible: interruptVisible,
        label: !input.canStopAndSend ? `割り込んで送信${unavailableSuffix}` : '割り込んで送信',
        title: !input.canStopAndSend
          ? 'この環境では割り込み送信を利用できません'
          : '現在の実行を停止して、すぐに送信します',
        disabled: true,
      },
    };
  }

  if (running) {
    const unavailable = !input.canQueue;
    return {
      queueAvailable,
      primary: {
        kind: 'queue',
        label: unavailable ? `キューに追加${unavailableSuffix}` : 'キューに追加',
        title: unavailable
          ? 'この環境ではキュー追加を利用できません'
          : '現在の実行が終わったら送信します',
        disabled: !queueAvailable,
        busy: false,
      },
      interrupt: {
        visible: true,
        label: !input.canStopAndSend ? `割り込んで送信${unavailableSuffix}` : '割り込んで送信',
        title: !input.canStopAndSend
          ? 'この環境では割り込み送信を利用できません'
          : '現在の実行を停止して、すぐに送信します',
        disabled: input.actionPending || input.sendBlocked || !input.canStopAndSend,
      },
    };
  }

  return {
    queueAvailable,
    primary: {
      kind: 'send',
      label: '送信',
      title: '送信',
      disabled: !input.hasDraft || input.actionPending || input.sendBlocked,
      busy: false,
    },
    interrupt: {
      visible: false,
      label: '割り込んで送信',
      title: '現在の実行を停止して、すぐに送信します',
      disabled: true,
    },
  };
}

export function ComposerActionButtons({
  policy,
  onPrimary,
  onInterrupt,
}: {
  policy: ComposerActionPolicy;
  onPrimary: () => void;
  onInterrupt: () => void;
}) {
  const unavailableReasons = [policy.primary, policy.interrupt]
    .filter((action) => action.label.includes('この環境では利用できません'))
    .map((action) => action.title);
  return (
    <div className="composer-action-buttons">
      {unavailableReasons.length > 0 && (
        <span className="composer-action-unavailable" role="status">
          {unavailableReasons.join(' / ')}
        </span>
      )}
      {policy.interrupt.visible && (
        <button
          type="button"
          className="composer-interrupt-btn"
          data-testid="composer-interrupt-button"
          disabled={policy.interrupt.disabled}
          onClick={onInterrupt}
          aria-label={policy.interrupt.label}
          title={policy.interrupt.title}
        >
          <Square size={14} />
          <span>{policy.interrupt.label}</span>
        </button>
      )}
      <button
        type="button"
        className={`send-btn ${policy.primary.kind === 'cancel' ? 'stop' : policy.primary.kind}`}
        data-testid="composer-send-button"
        disabled={policy.primary.disabled}
        onClick={onPrimary}
        aria-label={policy.primary.label}
        aria-busy={policy.primary.busy || undefined}
        title={policy.primary.title}
      >
        {policy.primary.kind === 'cancel' ? (
          <Square size={14} />
        ) : (
          <>
            {policy.primary.kind === 'queue' && <span className="send-btn-label">キュー</span>}
            <ArrowUp size={16} />
          </>
        )}
      </button>
    </div>
  );
}

export function Composer({ taskId }: { taskId: string }) {
  const storedDraft = useAppStore((s) => s.draftByTask[taskId]) ?? '';
  const setDraft = useAppStore((s) => s.setDraft);
  const startGoal = useAppStore((s) => s.startGoal);
  const restoreFailedGoalDraft = useAppStore((s) => s.restoreFailedGoalDraft);
  const goalDraftRecovered = useAppStore(
    (s) =>
      s.goalDraftRecoveryRevisionByTask[taskId] !== undefined &&
      s.goalDraftRecoveryRevisionByTask[taskId] === s.draftRevisionByTask[taskId],
  );
  const pauseGoal = useAppStore((s) => s.pauseGoal);
  const resumeGoal = useAppStore((s) => s.resumeGoal);
  const clearGoal = useAppStore((s) => s.clearGoal);
  const startTurn = useAppStore((s) => s.startTurn);
  const [modelQuestion, setModelQuestion] = useState<{ taskId: string; key: string } | null>(null);
  const queueMessage = useAppStore((s) => s.queueMessage);
  const stopAndSend = useAppStore((s) => s.stopAndSend);
  const cancelActiveTurn = useAppStore((s) => s.cancelActiveTurn);
  const supplement = useAppStore((s) => s.supplementByTask[taskId]);
  const webSearch = useAppStore((s) => s.webSearchByTask[taskId]);
  const [searchSelection, setSearchSelection] = useState<typeof modelQuestion>(null);
  const webSearchRequested = searchSelection?.taskId === taskId;
  const { createTask } = useTaskBoundary();
  const currentTask = useAppStore((state) => state.tasks.find(({ id }) => id === taskId));
  const currentProjectId = currentTask?.projectId ?? null;
  const goal = currentTask?.goalState ?? null;
  const toggleTeamView = useAppStore((s) => s.toggleTeamView);
  const sending = useAppStore((s) => s.sendingByTask[taskId]) ?? false;
  const permissionChanging = useAppStore((s) => s.permissionChangeByTask[taskId]) !== undefined;
  const projectSwitching = useAppStore((s) => s.projectSwitchingByTask[taskId]) ?? false;
  const turn = useAppStore((s) => s.turnByTask[taskId]);
  const persistentAccepted = useAppStore(
    (s) => turn !== undefined && s.persistentTurnByTask[taskId] === turn.turnId,
  );
  const persistentSelected = useAppStore(
    (s) => !!s.persistentToken && s.runtime.persistentOffer?.taskId === taskId,
  );
  const queued = useAppStore((s) => s.queuedByTask[taskId]) ?? [];
  const draftAttachments =
    useAppStore((s) => s.draftAttachmentsByTask[taskId]) ?? EMPTY_ATTACHMENTS;
  const attachmentIds = useMemo(
    () => directTurnAttachmentIds(draftAttachments),
    [draftAttachments],
  );
  const attachmentCapability = useAppStore((s) => s.attachmentCapabilityByTask[taskId]);
  const attachmentBusy = useAppStore((s) => s.attachmentBusyByTask[taskId]) ?? false;
  const attachmentDropPending = useAppStore((s) => s.attachmentDropByTask[taskId]) !== undefined;
  const attachmentDropRetry = useAppStore((s) => s.attachmentDropRetryByTask[taskId]) === true;
  const desktopControlDropActivity = useAppStore((s) => s.desktopControlDropActivity);
  const desktopControlDropActive = desktopControlDropActivity?.active !== false;
  const attachmentReconciliation = useAppStore((s) => s.attachmentReconciliationByTask[taskId]);
  const attachmentBlocked =
    attachmentBusy || attachmentDropPending || attachmentReconciliation !== undefined;
  const refreshDraftAttachments = useAppStore((s) => s.refreshDraftAttachments);
  const attachmentError = useAppStore((s) => s.attachmentErrorByTask[taskId]);
  const attachmentAnnouncement = useAppStore((s) => s.attachmentAnnouncementByTask[taskId]);
  const pickDraftAttachment = useAppStore((s) => s.pickDraftAttachment);
  const pasteDraftAttachment = useAppStore((s) => s.pasteDraftAttachment);
  const setAttachmentError = useAppStore((s) => s.setAttachmentError);
  const removeDraftAttachment = useAppStore((s) => s.removeDraftAttachment);
  const toast = useAppStore((s) => s.toast);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const runtime = useAppStore((s) => s.runtime);
  const aiConnectionRequired = runtime.aiConnectionRequired === true;
  const currentTeam = useAppStore((s) => s.teamByTask[taskId]);
  const skillCatalog = useAppStore((s) =>
    s.skillCatalogTaskId === taskId ? s.skillCatalog : EMPTY_SKILL_CATALOG,
  );
  const skillCatalogTaskId = useAppStore((s) => s.skillCatalogTaskId);
  const skillCatalogRevision = useAppStore((s) => s.skillCatalogRevision);
  const selectedSkills =
    useAppStore((s) => s.skillSelectionByTask[taskId]) ?? EMPTY_SKILL_SELECTION;
  const skillSelectionLoading = useAppStore((s) => s.skillSelectionLoadingByTask[taskId] === true);
  const mentions = useMemo(
    () => skillMentions(storedDraft, selectedSkills),
    [storedDraft, selectedSkills],
  );
  const aliasCaretRef = useRef<number | null>(null);
  const warnedSkillDraft = useRef<{ taskId: string; text: string } | null>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [compositionDraft, setCompositionDraft] = useState<string | null>(null);
  const composing = compositionDraft !== null;
  const draft = compositionDraft ?? storedDraft;
  const sendText = storedDraft;
  const loadSkills = useAppStore((s) => s.loadSkills);
  const setSkillSelection = useAppStore((s) => s.setSkillSelection);
  // The V2 Model Picker replaces the legacy chip only once Main has answered `true` for *this*
  // Task (UI slice U1b). `enabled === null` (unresolved, in flight, or a backend without the
  // `models` API) and a stale answer for the previous Task both keep the legacy chip, so the flag
  // being off — or the query never arriving — is indistinguishable from today's UI.
  const modelPickerV2 = useAppStore((s) => isModelPickerV2Active(s.modelPicker, taskId));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const restorePreviewFocus = useCallback(() => {
    const draft = textareaRef.current;
    if (draft?.isConnected && !draft.disabled && !draft.closest('[inert]')) {
      draft.focus({ preventScroll: true });
    }
  }, []);
  const editorRef = useRef<HTMLDivElement>(null);
  const [imageDropTarget, setImageDropTarget] = useState<{
    taskId: string;
    selectionIdentity: string;
    activityGeneration: number | undefined;
    invalidated: boolean;
  } | null>(null);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);
  const attachmentRemoveRefs = useRef(new Map<string, HTMLButtonElement>());
  // `/goal` changes the meaning of this same Composer for one send. It deliberately does not open
  // a second input: the armed chip and placeholder are the only extra UI needed to make the mode
  // visible and cancelable.
  const [goalRequested, setGoalRequested] = useState(false);
  const [goalEditDraftBackup, setGoalEditDraftBackup] = useState<string | null>(null);
  const [goalControlPending, setGoalControlPending] = useState(false);
  const goalStartPendingRef = useRef(false);
  const goalModeRevisionRef = useRef(0);
  const goalMountRef = useRef<object | null>(null);
  useEffect(() => {
    const mount = {};
    goalMountRef.current = mount;
    return () => {
      goalMountRef.current = null;
    };
  }, [taskId]);
  // Armed by the plus menu, consumed by the next send. One-shot rather than a mode, so a user who
  // opens the menu and changes their mind is not stuck generating images.
  const [imageRequested, setImageRequested] = useState(false);
  const imageRequestRevisionRef = useRef(0);
  const [slashSelection, setSlashSelection] = useState(0);
  const [slashDismissedDraft, setSlashDismissedDraft] = useState<string | null>(null);
  const [composerCursor, setComposerCursor] = useState(draft.length);
  const [turnActionPending, setTurnActionPending] = useState<
    'queue' | 'interrupt' | 'cancel' | null
  >(null);
  const turnActionPendingRef = useRef<'queue' | 'interrupt' | 'cancel' | null>(null);
  const [turnActionError, setTurnActionError] = useState<string | null>(null);
  const [turnStartError, setTurnStartError] = useState<{ taskId: string; message: string } | null>(
    null,
  );
  const turnStartRequestRef = useRef(0);
  const operationError =
    turnActionError ?? (turnStartError?.taskId === taskId ? turnStartError.message : null);

  const autoContinue = useTeamAutoContinue(taskId);
  const turnActive = turn ? turn.status === 'running' || turn.status === 'canceling' : false;

  const attachmentPolicy = attachmentInteractionPolicy({
    draftCount: draftAttachments.length,
    turnActive,
    goalRequested,
    capabilityStatus: attachmentCapability?.status ?? 'pending',
    capabilityReason: attachmentCapability?.reason ?? '画像添付の準備状況を確認中です',
  });
  const attachmentErrorId = attachmentError ? `composer-attachment-error-${taskId}` : undefined;
  const imageDropAvailable = typeof window.sprintCoder?.attachments?.subscribeDrop === 'function';
  const imageDropUnavailableReason =
    (currentTask === undefined ? 'タスクを確認できません。' : null) ??
    (currentTask?.archived ? 'アーカイブ済みのタスクには画像を追加できません。' : null) ??
    (goal?.status === 'active' ? 'Goal実行中は画像を追加できません。' : null) ??
    attachmentPolicy.attachUnavailableReason ??
    (currentTask?.activeTurnId != null || taskHasRunningWork(currentTask?.runningWork)
      ? 'タスクの実行が完了してから画像を追加してください。'
      : null) ??
    (attachmentBlocked ? '画像の準備が完了してから追加してください' : null) ??
    (permissionChanging || projectSwitching || sending || goalControlPending
      ? '現在の操作が完了してから画像を追加してください'
      : null) ??
    (attachmentDropRetry ? '画像添付の対応を再確認してから追加してください' : null) ??
    (draftAttachments.length >= IMAGE_ATTACHMENT_MAX_COUNT
      ? '画像は1回の送信につき4枚まで添付できます'
      : null) ??
    (draftAttachments.reduce((total, image) => total + image.byteLength, 0) >=
    IMAGE_ATTACHMENT_MAX_TOTAL_BYTES
      ? '画像の合計サイズは16MB以下にしてください'
      : null);
  const imageDropSelection =
    imageDropAvailable && !desktopControlDropActive && imageDropUnavailableReason === null
      ? (attachmentCapability?.selectionIdentity ?? undefined)
      : undefined;
  const imageDropHighlighted =
    imageDropTarget !== null &&
    !imageDropTarget.invalidated &&
    imageDropTarget.taskId === taskId &&
    imageDropTarget.activityGeneration === desktopControlDropActivity?.generation &&
    imageDropTarget.selectionIdentity === imageDropSelection;
  if (imageDropTarget !== null && !imageDropTarget.invalidated && !imageDropHighlighted)
    setImageDropTarget({ ...imageDropTarget, invalidated: true });
  useEffect(() => {
    if (!imageDropAvailable) return;
    function clearImageDropTarget(): void {
      setImageDropTarget(null);
    }
    function invalidateImageDropTarget(): void {
      setImageDropTarget((target) => (target === null ? null : { ...target, invalidated: true }));
    }
    function clearOutsideEditor(event: Event): void {
      if (!(event.target instanceof Node) || !editorRef.current?.contains(event.target))
        clearImageDropTarget();
    }
    window.addEventListener('dragenter', clearOutsideEditor);
    window.addEventListener('dragover', clearOutsideEditor);
    window.addEventListener('dragend', clearImageDropTarget);
    window.addEventListener('blur', invalidateImageDropTarget);
    return () => {
      window.removeEventListener('dragenter', clearOutsideEditor);
      window.removeEventListener('dragover', clearOutsideEditor);
      window.removeEventListener('dragend', clearImageDropTarget);
      window.removeEventListener('blur', invalidateImageDropTarget);
    };
  }, [imageDropAvailable]);
  useLayoutEffect(() => {
    if (!imageDropHighlighted) return;
    const ancestry = new Set<Node>();
    for (let node: Node | null = editorRef.current; node !== null; node = node.parentNode)
      ancestry.add(node);
    const observer = new MutationObserver((changes) => {
      if (
        changes.some(({ removedNodes }) =>
          Array.from(removedNodes).some((node) => ancestry.has(node)),
        )
      )
        setImageDropTarget((target) => (target === null ? null : { ...target, invalidated: true }));
    });
    // SurfaceLayer can move an existing Composer without unmounting it.
    for (const node of ancestry) observer.observe(node, { childList: true });
    return () => observer.disconnect();
  }, [imageDropHighlighted]);

  const canQueue = typeof window.sprintCoder?.turns?.queue === 'function';
  const canStopAndSend = typeof window.sprintCoder?.turns?.stopAndSend === 'function';
  const canCancel = typeof window.sprintCoder?.turns?.cancel === 'function';
  const token = slashTokenAtCursor(draft, composerCursor);
  const slashMatch = token && !mentions.some((m) => m.start === token.start) ? token : null;
  const skillOnly = slashMatch !== null && draft[slashMatch.start] === '$';
  const slashQuery = slashMatch?.query ?? null;
  const skillIndex = useMemo(
    () => buildSkillSearchIndex(skillCatalog),
    // Main returns a stable revision. Avoid rebuilding the index when unrelated store state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [skillCatalogRevision, skillCatalogTaskId],
  );
  const slashCommands = useMemo(
    () => (slashQuery === null || skillOnly ? [] : filterSlashCommands(SLASH_COMMANDS, slashQuery)),
    [slashQuery, skillOnly],
  );
  const slashSkills = useMemo(
    () => (slashQuery === null ? [] : filterSkillSearchIndex(skillIndex, slashQuery)),
    [skillIndex, slashQuery],
  );
  const teamStarted = currentTeam?.workers.some(({ kind }) => kind === 'worker') ?? false;
  const connection = useAppStore((s) =>
    s.modelPicker.taskId === taskId ? s.modelPicker.selection?.connectionId : null,
  );
  const target = useLocalPreviewTarget(taskId);
  const supplementKey =
    target && JSON.stringify([target.connectionId, target.modelId, target.revision]);
  const supplementSelected =
    modelQuestion?.taskId === taskId && modelQuestion.key === supplementKey;
  const permission = useAppStore((s) => s.permissionByTask[taskId]);
  const searchApi = LOCAL_WEB_SEARCH_ENABLED ? window.sprintCoder?.webSearch : undefined;
  const searchConnection = target?.connectionId;
  const searchModel = target?.modelId;
  // A new check also invalidates an earlier reply when the user switches back to the same model.
  const searchCheck = useMemo(
    () => ({
      taskId,
      connectionId: searchConnection,
      modelId: searchModel,
      revision: target?.revision,
      supplementSelected,
      currentTask,
      permission,
      permissionChanging,
      turnActive,
      sending,
    }),
    [
      taskId,
      searchConnection,
      searchModel,
      target?.revision,
      supplementSelected,
      currentTask,
      permission,
      permissionChanging,
      turnActive,
      sending,
    ],
  );
  const [checked, setChecked] = useState<{
    check: typeof searchCheck;
    result: WebSearchEligibility | null;
  }>();
  const checkGeneration = useRef(0);
  useEffect(() => {
    const { taskId, connectionId, modelId, supplementSelected } = searchCheck;
    if (!searchApi?.eligibility || !connectionId || !modelId) return;
    let current = true;
    void searchApi
      .eligibility({
        taskId,
        connectionId,
        modelId,
        supplementSelected,
        generation: ++checkGeneration.current,
      })
      .then((result) => {
        if (current) setChecked({ check: searchCheck, result });
      })
      .catch(() => {
        if (current) setChecked({ check: searchCheck, result: null });
      });
    return () => {
      current = false;
    };
  }, [searchApi, searchCheck]);
  const eligibility = checked?.check === searchCheck ? checked.result : undefined;
  const searchReason =
    eligibility === undefined
      ? 'Web検索の可否を確認中です。'
      : !eligibility
        ? 'Web検索の可否を確認できません。接続を確認してください。'
        : !eligibility.eligible
          ? [eligibility.reasonMessage, eligibility.nextAction].filter(Boolean).join(' ') ||
            'Web検索を利用できません。'
          : supplementSelected
            ? '選択IDの補足を解除してください。'
            : sending || turnActive || permissionChanging
              ? '処理が終わってから選んでください。'
              : undefined;
  const officialAstra = useAppStore(
    (s) =>
      s.modelPicker.taskId === taskId &&
      !!s.modelPicker.selection?.connectionId &&
      !s.modelPicker.selection.connectionId.startsWith('builtin:') &&
      s.modelPicker.selection.requestedProvider === 'openai' &&
      s.modelPicker.selection.requestedModel === 'gpt-6.3-astra',
  );
  const activeOfficialTask = useRef<string | null>(null);
  useEffect(() => {
    if (turnActive && officialAstra) activeOfficialTask.current = taskId;
    if (!turnActive) {
      const refresh = activeOfficialTask.current === taskId && officialAstra;
      activeOfficialTask.current = null;
      if (refresh) void useAppStore.getState().loadRuntime();
    }
  }, [turnActive, officialAstra, taskId]);
  const skillRuntime = skillRuntimeForConnection(connection, runtime.kind);
  const selectedSkillChips = selectedSkills.map((selection) => {
    const catalogItem =
      skillCatalogTaskId === taskId && skillCatalogRevision !== null
        ? skillCatalog.find((item) => matchesSkillSelection(selection, item))
        : undefined;
    const unavailable =
      skillCatalogTaskId !== taskId || skillCatalogRevision === null
        ? undefined
        : catalogItem === undefined
          ? '選択した内容のSkillが見つかりません'
          : skillUnavailable(catalogItem, skillRuntime, selectedSkills, teamStarted, true);
    return { selection, catalogItem, unavailable };
  });
  const unavailableSkill = selectedSkillChips.some(({ unavailable }) => unavailable !== undefined);
  const autoSkillCount = skillCatalog.filter(
    (item) =>
      item.enabled &&
      item.activationPolicy === 'auto-allowed' &&
      item.compatibility.runtimeSupport[skillRuntime] !== 'blocked',
  ).length;
  const goalSupported =
    typeof window !== 'undefined' && typeof window.sprintCoder?.goals?.start === 'function';
  const teamSupported = typeof window !== 'undefined' && window.sprintCoder?.teams !== undefined;
  const slashUnavailable = useMemo<Partial<Record<SlashCommandId, string>>>(
    () => ({
      ...(!goalSupported
        ? { goal: 'Goal設定に対応していません' }
        : attachmentBlocked
          ? { goal: '画像の準備が完了してからGoalを設定してください' }
          : attachmentPolicy.goalBlocked
            ? { goal: '画像を削除してからGoalを設定してください' }
            : {}),
      ...(!teamSupported ? { team: 'Teamビューに対応していません' } : {}),
      ...(runtime.kind === 'codex' && runtime.codexReadiness === 'ready'
        ? {}
        : {
            image:
              runtime.kind === 'codex'
                ? 'Codex CLIが見つかりません'
                : 'Codex Runtime選択時に画像生成を使えます',
          }),
    }),
    [
      attachmentPolicy.goalBlocked,
      attachmentBlocked,
      goalSupported,
      runtime.codexReadiness,
      runtime.kind,
      teamSupported,
    ],
  );
  const slashItems = useMemo<SlashMenuItem[]>(
    () => [
      ...slashCommands.map((command) => ({
        key: `command:${command.id}`,
        group: 'コマンド' as const,
        command: command.command,
        label: command.label,
        description: command.description,
        ...(slashUnavailable[command.id] === undefined
          ? {}
          : { unavailable: slashUnavailable[command.id] }),
      })),
      ...slashSkills.map((skill) => {
        const skillKey = `${skill.ref.source}:${skill.ref.skillId}:${skill.ref.digest}`;
        const unavailable = skillSelectionLoading
          ? SKILL_SELECTION_LOADING_MESSAGE
          : skillUnavailable(skill, skillRuntime, selectedSkills, teamStarted);
        return {
          key: `skill:${skillKey}`,
          group:
            skill.ref.source === 'builtin'
              ? ('Built-in Skills' as const)
              : skill.ref.source === 'agents'
                ? ('Codex Skills' as const)
                : skill.ref.source === 'claude'
                  ? ('Claude Code Skills' as const)
                  : skill.ref.source !== 'created'
                    ? providerSkillGroups[skill.ref.source]
                    : skill.kind === 'team'
                      ? ('Team Skills' as const)
                      : ('Chat Skills' as const),
          command: `${skillOnly ? '$' : '/'}${skill.ref.skillId}`,
          label: skill.name,
          description: skill.description,
          ...(unavailable === undefined ? {} : { unavailable }),
        };
      }),
    ],
    [
      teamStarted,
      selectedSkills,
      skillSelectionLoading,
      skillRuntime,
      skillOnly,
      slashCommands,
      slashSkills,
      slashUnavailable,
    ],
  );
  const slashOpen = !composing && slashQuery !== null && draft !== slashDismissedDraft;
  const activeSlashSelection = Math.min(slashSelection, Math.max(0, slashItems.length - 1));

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    if (aliasCaretRef.current !== null) {
      node.setSelectionRange(aliasCaretRef.current, aliasCaretRef.current);
      aliasCaretRef.current = null;
    }
    syncMirrorScroll(node);
  }, [draft, composing]);

  function syncMirrorScroll(node: HTMLTextAreaElement) {
    if (mirrorRef.current) {
      mirrorRef.current.scrollTop = node.scrollTop;
      mirrorRef.current.scrollLeft = node.scrollLeft;
    }
  }

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  // Focus restoration after send (a11y fix, Phase 7 / NFR-A11Y-02): the textarea is
  // `disabled={sending}` for the brief window between `startTurn` firing and the `turn.accepted`
  // event reconciling it back to `false` (see appStore.ts). Disabling a focused element drops
  // keyboard focus to `document.body` — the same defocus-on-disable/inert class of bug fixed
  // elsewhere for the Team morph (TeamCanvas.tsx/TeamListView.tsx/App.tsx) — so every keyboard-only
  // message send was silently losing focus for that window. Only re-focus if it actually landed on
  // `<body>`, so a deliberate click elsewhere during that brief gap isn't overridden.
  const wasSendingRef = useRef(sending);
  useEffect(() => {
    if (wasSendingRef.current && !sending && document.activeElement === document.body) {
      textareaRef.current?.focus({ preventScroll: true });
    }
    wasSendingRef.current = sending;
  }, [sending]);

  const localImport =
    !goalRequested &&
    !imageRequested &&
    draftAttachments.length === 0 &&
    localSkillRequest(sendText) !== null;
  const githubAction = !goalRequested && !imageRequested ? parseGithubChatInput(sendText) : null;
  const githubDraft = githubAction !== null && isGithubIssueDraftRequest(sendText);
  const githubActionHasExtras =
    githubAction !== null &&
    !githubDraft &&
    (draftAttachments.length > 0 || selectedSkills.length > 0);
  const canOmitSkillsForIssue =
    !webSearchRequested &&
    githubAction?.operation === 'write' &&
    githubAction.input.kind === 'create' &&
    githubAction.input.request.action === 'issue' &&
    selectedSkills.length > 0 &&
    draftAttachments.length === 0 &&
    !turnActive;
  const closingIssue =
    githubAction?.operation === 'write' &&
    (githubAction.input.kind === 'create'
      ? githubAction.input.request.action
      : githubAction.input.action) === 'close';
  const githubExample =
    githubAction?.input.kind === 'incomplete'
      ? githubAction.operation === 'push'
        ? GITHUB_PUSH_INPUT_EXAMPLE
        : githubInputTemplate(githubAction.input.action, sendText)
      : null;
  const sendBlockedByState =
    (aiConnectionRequired && githubAction === null && !localImport) ||
    skillSelectionLoading ||
    composing ||
    permissionChanging ||
    attachmentBlocked ||
    goalControlPending ||
    projectSwitching ||
    attachmentPolicy.sendBlocked ||
    (turnActive && goalRequested);
  const searchConflict = !webSearchRequested
    ? null
    : !searchApi || searchSelection.key !== supplementKey
      ? '接続またはモデルが変わりました。Web検索を選び直してください。'
      : selectedSkills.length ||
          draftAttachments.length ||
          imageRequested ||
          goalRequested ||
          goal ||
          currentTask?.goal ||
          persistentSelected ||
          supplementSelected ||
          githubAction ||
          localImport ||
          shouldOpenTeamCanvas(sendText, { goalRequested, imageRequested })
        ? 'Web検索はほかの操作や添付と併用できません。どちらかを解除してください。'
        : searchReason;
  const sendBlocked =
    !!searchConflict ||
    sendBlockedByState ||
    (!localImport && unavailableSkill) ||
    githubActionHasExtras;
  const issueApprovalDisabled = sendBlockedByState || sending || turnActionPending !== null;
  const side = sideQuestion(sendText);
  const actionPolicy = composerActionPolicy(
    side !== null
      ? {
          turnStatus: 'idle',
          hasDraft: true,
          canQueue: false,
          canStopAndSend: false,
          canCancel: false,
          actionPending: sending,
          sendBlocked: false,
        }
      : {
          supplement,
          webSearch,
          turnStatus: turn?.status === 'canceling' ? 'canceling' : turnActive ? 'running' : 'idle',
          hasDraft: sendText.trim().length > 0,
          canQueue,
          canStopAndSend,
          canCancel,
          actionPending: sending || turnActionPending !== null,
          sendBlocked,
        },
  );
  const officialOffer =
    side === null &&
    officialAstra &&
    runtime.officialPersistentOffer?.taskId === taskId &&
    runtime.officialPersistentOffer.connectionId === connection &&
    !turnActive &&
    !goalRequested &&
    !imageRequested &&
    !localImport &&
    !githubAction &&
    !draftAttachments.length
      ? runtime.officialPersistentOffer
      : null;
  const [expiredToken, setExpiredToken] = useState<string | null>(null);
  useEffect(() => {
    if (!officialOffer) return;
    const timer = setTimeout(
      () => setExpiredToken(officialOffer.token),
      Math.max(0, officialOffer.expiresAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [officialOffer]);
  const expired = officialOffer !== null && expiredToken === officialOffer.token;
  const draftRevision = useAppStore((s) => s.draftRevisionByTask[taskId]);
  const [consent, setConsent] = useState<{
    offer: typeof officialOffer;
    draft: string;
    draftRevision: number | undefined;
  } | null>(null);
  const confirmed =
    consent !== null &&
    !expired &&
    consent.offer === officialOffer &&
    consent.draft === draft &&
    consent.draftRevision === draftRevision &&
    !composing &&
    !sending;
  if (consent && !confirmed) setConsent(null);
  // Consume synchronously, including a second click before React renders the disabled button.
  const consumed = useRef(false);
  function setOfficialConsent(value: boolean) {
    consumed.current = !value;
    setConsent(value ? { offer: officialOffer, draft, draftRevision } : null);
  }
  let inputPlaceholder = '作業を依頼（/ で Skill）';
  if (turn?.status === 'canceling') {
    inputPlaceholder = '停止中（完了後に送信できます）';
  } else if (turnActive) {
    inputPlaceholder = actionPolicy.queueAvailable
      ? '実行中（Enterでキューに追加）'
      : '実行中（完了後に送信できます）';
  } else if (goalRequested) {
    inputPlaceholder = 'Goalを入力（Enterで開始 / Escでキャンセル）';
  }
  const inputHintId = draft.length === 0 ? `composer-input-hint-${taskId}` : undefined;
  const inputDescription = [inputHintId, attachmentErrorId].filter(Boolean).join(' ') || undefined;

  function updateImageRequested(next: boolean): void {
    imageRequestRevisionRef.current += 1;
    setImageRequested(next);
  }

  // Ctrl+V / Cmd+V with an image on the clipboard attaches it instead of pasting nothing visible.
  // Only the *decision* is made here — Main reads the clipboard bytes itself (see
  // main/image-attachment-store.ts), so the Renderer never carries image content.
  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    if (!clipboardCarriesImage(event.clipboardData)) return;
    event.preventDefault();
    if (!attachmentPolicy.attachSupported) {
      setAttachmentError(
        taskId,
        attachmentPolicy.attachUnavailableReason ?? '画像を添付できません',
      );
      return;
    }
    void pasteDraftAttachment(taskId);
  }

  function handleImageDragOver(event: DragEvent<HTMLDivElement>): void {
    if (
      !imageDropAvailable ||
      desktopControlDropActive ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target) ||
      !carriesDroppedFiles(event.dataTransfer)
    )
      return;
    // Cancelling dragover lets even rejected file drops reach the editor to show their reason.
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (imageDropSelection === undefined || !mayCarryDroppedImage(event.dataTransfer)) return;
    if (event.type === 'dragenter' && imageDropTarget === null)
      setImageDropTarget({
        taskId,
        selectionIdentity: imageDropSelection,
        activityGeneration: desktopControlDropActivity?.generation,
        invalidated: false,
      });
  }

  function handleImageDragLeave(event: DragEvent<HTMLDivElement>): void {
    const next =
      event.relatedTarget ??
      event.currentTarget.ownerDocument.elementFromPoint?.(event.clientX, event.clientY);
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setImageDropTarget(null);
  }

  function handleImageDrop(event: DragEvent<HTMLDivElement>): void {
    setImageDropTarget(null);
    if (
      !imageDropAvailable ||
      desktopControlDropActive ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target) ||
      !carriesDroppedFiles(event.dataTransfer)
    )
      return;
    // Prevent a default file navigation. The isolated listener receives the original drop.
    event.preventDefault();
    if (imageDropSelection === undefined)
      setAttachmentError(taskId, imageDropUnavailableReason ?? '画像添付の準備状況を確認中です');
    else if (
      event.currentTarget.hasAttribute('data-image-drop-rearm-required') ||
      (imageDropTarget?.invalidated && imageDropTarget.taskId === taskId)
    )
      setAttachmentError(
        taskId,
        '画像をドロップできる状態が変わりました。もう一度ドラッグしてください。',
      );
    else if (event.dataTransfer.files.length === 0)
      setAttachmentError(
        taskId,
        '画像ファイルを取得できませんでした。端末に保存した画像を選び直してください。',
      );
  }

  async function handleRemoveAttachment(attachmentId: string): Promise<void> {
    const index = draftAttachments.findIndex(({ id }) => id === attachmentId);
    const nextId = draftAttachments[index + 1]?.id;
    const previousId = draftAttachments[index - 1]?.id;
    if (!(await removeDraftAttachment(taskId, attachmentId))) return;
    requestAnimationFrame(() => {
      focusAfterAttachmentRemoval({
        nextId,
        previousId,
        removeRefs: attachmentRemoveRefs.current,
        plusTrigger: plusTriggerRef.current,
        textarea: textareaRef.current,
      });
    });
  }

  function handleSend(officialPersistentToken?: string) {
    if (side !== null) {
      void runSideCommand(taskId, sendText, side);
      return;
    }
    if (officialPersistentToken && (!confirmed || consumed.current)) return;
    setOfficialConsent(false);
    const state = useAppStore.getState();
    if (
      goalStartPendingRef.current ||
      state.skillSelectionLoadingByTask[taskId] ||
      attachmentDraftIsUnresolved(state, taskId)
    )
      return;
    const raw = sendText;
    if (
      officialPersistentToken &&
      (turnActive ||
        goalRequested ||
        imageRequested ||
        localImport ||
        draftAttachments.length ||
        githubAction ||
        shouldOpenTeamCanvas(raw, { goalRequested, imageRequested }))
    )
      return;
    if (!raw.trim() || actionPolicy.primary.disabled || actionPolicy.primary.kind === 'cancel')
      return;
    if (!localImport && needsSkillMentionConfirmation(raw)) return;
    // Enter while the slash picker is open already runs `/team` through runSlashCommand. Keep the
    // send button and `/team ` (with a trailing space) consistent: a standalone command opens the
    // Canvas, while `/team <request>` remains a message and Main routes it through Sprint Coder
    // Team. The explicit prefix stays in history as an auditable statement of Team intent.
    if (shouldOpenTeamCanvas(raw, { goalRequested, imageRequested })) {
      setDraft(taskId, '');
      void toggleTeamView(taskId);
      return;
    }
    if (goalRequested) {
      goalStartPendingRef.current = true;
      const mount = goalMountRef.current;
      const modeRevision = goalModeRevisionRef.current;
      const ownsLocalMode = () =>
        goalMountRef.current === mount && goalModeRevisionRef.current === modeRevision;
      setGoalRequested(false);
      setDraft(taskId, '');
      const draftRevision = useAppStore.getState().draftRevisionByTask[taskId] ?? 0;
      setGoalControlPending(true);
      void (async () => {
        try {
          if (!(await startGoal(taskId, raw))) {
            const restored = restoreFailedGoalDraft(taskId, draftRevision, raw);
            if (ownsLocalMode()) {
              if (restored) setGoalRequested(true);
              else setGoalEditDraftBackup(null);
            }
          } else if (ownsLocalMode()) {
            setGoalEditDraftBackup(null);
          }
        } finally {
          goalStartPendingRef.current = false;
          if (goalMountRef.current === mount) setGoalControlPending(false);
        }
      })();
      return;
    }
    // The prefix goes into the stored message rather than being injected invisibly in the adapter.
    // The issue names this as an open question; traceability wins. An image appearing with no
    // explanation in the history is worse than a visible directive, and a hidden one would make
    // "why did this turn generate an image?" unanswerable after the fact.
    const text = composerMessageText(raw, imageRequested);
    updateImageRequested(false);
    if (!turnActive) {
      startMessage(
        text,
        localImport ? [] : undefined,
        directTurnAttachmentIds(draftAttachments),
        officialPersistentToken,
      );
      return;
    }
    if (actionPolicy.primary.kind === 'queue') {
      runTurnAction('queue', () => queueMessage(taskId, text, localImport ? [] : undefined));
    }
  }

  function needsSkillMentionConfirmation(text: string): boolean {
    const warned = warnedSkillDraft.current;
    if (
      (warned?.taskId !== taskId || warned.text !== text) &&
      hasUnselectedSkillMention(text, selectedSkills, skillCatalog)
    ) {
      warnedSkillDraft.current = { taskId, text };
      setTurnStartError({
        taskId,
        message:
          '入力した名前のSkillが選択されていません。/ で選ぶか、もう一度送信するとSkillを使わずに送れます。',
      });
      return true;
    }
    warnedSkillDraft.current = null;
    if (warned?.taskId === taskId) setTurnStartError(null);
    return false;
  }

  function requestIssueApproval(): void {
    const state = useAppStore.getState();
    if (
      !canOmitSkillsForIssue ||
      issueApprovalDisabled ||
      state.selectedTaskId !== taskId ||
      state.draftByTask[taskId] !== sendText ||
      state.sendingByTask[taskId] ||
      state.projectSwitchingByTask[taskId] ||
      state.skillSelectionLoadingByTask[taskId] ||
      !state.skillSelectionByTask[taskId]?.length ||
      state.draftAttachmentsByTask[taskId]?.length ||
      attachmentDraftIsUnresolved(state, taskId)
    )
      return;
    startMessage(sendText, [], []);
  }

  function startMessage(
    text: string,
    skills?: readonly TurnSkillSelection[],
    attachmentIds?: readonly string[],
    officialPersistentToken?: string,
  ): Promise<void> | undefined {
    const request = ++turnStartRequestRef.current;
    setTurnStartError(null);
    setTurnActionError(null);
    const once = modelQuestion?.taskId === taskId;
    if (
      webSearchRequested &&
      (searchConflict || officialPersistentToken || skills || attachmentIds?.length)
    ) {
      setTurnStartError({
        taskId,
        message: searchConflict || 'Web検索はほかの操作と併用できません。',
      });
      return;
    }
    setSearchSelection(null);
    setModelQuestion(null);
    if (
      once &&
      (modelQuestion.key !== supplementKey ||
        officialPersistentToken ||
        skills ||
        attachmentIds?.length)
    ) {
      setTurnStartError({
        taskId,
        message: '入力または選択が変わりました。送信内容を確認してください。',
      });
      return;
    }
    const sending = webSearchRequested
      ? startTurn(taskId, text, skills, attachmentIds, undefined, false, true)
      : once
        ? startTurn(taskId, text, skills, attachmentIds, undefined, true)
        : officialPersistentToken
          ? startTurn(taskId, text, skills, attachmentIds, officialPersistentToken)
          : startTurn(taskId, text, skills, attachmentIds);
    return sending.then((message) => {
      if (turnStartRequestRef.current === request && message !== null)
        setTurnStartError({ taskId, message });
    });
  }

  function runTurnAction(
    action: 'queue' | 'interrupt' | 'cancel',
    operation: () => Promise<boolean>,
  ): void {
    // The ref closes the same-event-loop gap before React commits the disabled state. A fast
    // double-click (or Enter immediately followed by click) must never enqueue/cancel twice.
    if (turnActionPendingRef.current !== null) return;
    turnActionPendingRef.current = action;
    setTurnActionError(null);
    setTurnStartError(null);
    setTurnActionPending(action);
    void operation()
      .then((completed) => {
        if (!completed) {
          setTurnActionError(
            action === 'cancel'
              ? '実行を停止できませんでした。Turnを実行中に戻しました。'
              : '操作を完了できませんでした。入力内容とSkillを復元しました。',
          );
        }
      })
      .finally(() => {
        turnActionPendingRef.current = null;
        setTurnActionPending(null);
      });
  }

  function handlePrimaryAction(): void {
    if (actionPolicy.primary.disabled) return;
    if (actionPolicy.primary.kind === 'cancel') {
      if (webSearch) {
        const state = useAppStore.getState();
        if (state.selectedTaskId === taskId) state.stopWebSearch(taskId, webSearch.attempt);
        return;
      }
      if (supplement) {
        const state = useAppStore.getState();
        if (state.selectedTaskId === taskId) state.stopSupplement(taskId, supplement.attempt);
        return;
      }
      if (
        useAppStore.getState().supplementByTask[taskId] ||
        useAppStore.getState().webSearchByTask[taskId]
      )
        return;
      runTurnAction('cancel', () => cancelActiveTurn(taskId));
      return;
    }
    handleSend();
  }

  function handleInterrupt(): void {
    if (webSearchRequested) return;
    if (attachmentDraftIsUnresolved(useAppStore.getState(), taskId)) return;
    const raw = sendText;
    if (!raw.trim() || actionPolicy.interrupt.disabled) return;
    if (!localImport && needsSkillMentionConfirmation(raw)) return;
    const text = composerMessageText(raw, imageRequested);
    const restoreImageRequest = imageRequested;
    updateImageRequested(false);
    const imageRequestRevision = imageRequestRevisionRef.current;
    runTurnAction('interrupt', async () => {
      const result = await stopAndSend(taskId, text, localImport ? [] : undefined);
      if (!result.completed) {
        const recovery = imageRequestFailureRecovery({
          currentDraft: useAppStore.getState().draftByTask[taskId] ?? '',
          rawDraft: raw,
          imageRequested: restoreImageRequest,
          draftRestored: result.draftRestored,
          imageModeUnchanged: imageRequestRevisionRef.current === imageRequestRevision,
        });
        if (recovery.rearm) {
          setDraft(taskId, recovery.draft);
          updateImageRequested(true);
        }
      }
      return result.completed;
    });
  }

  function runGoalControl(action: () => Promise<void>): void {
    if (goalControlPending) return;
    setGoalControlPending(true);
    void action().finally(() => setGoalControlPending(false));
  }

  function cancelGoalRequest(): void {
    goalModeRevisionRef.current += 1;
    const currentDraft = useAppStore.getState().draftByTask[taskId] ?? '';
    setDraft(
      taskId,
      goalStartPendingRef.current ? currentDraft : (goalEditDraftBackup ?? currentDraft),
    );
    setGoalEditDraftBackup(null);
    setGoalRequested(false);
  }

  function removeActiveSlashToken(restoreTextareaFocus = true): void {
    if (slashMatch === null) return;
    const nextDraft = removeSlashToken(draft, slashMatch);
    const nextCursor = slashMatch.start;
    setDraft(taskId, nextDraft);
    setComposerCursor(nextCursor);
    if (!restoreTextareaFocus) return;
    requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
      textareaRef.current?.focus({ preventScroll: true });
    });
  }

  function runSlashCommand(command: SlashCommand) {
    if (command.id === 'side' && side !== null) {
      void runSideCommand(taskId, sendText, side);
      return;
    }
    removeActiveSlashToken(command.id !== 'side');
    setSlashDismissedDraft(null);
    switch (command.id) {
      case 'side':
        openSideChat();
        break;
      case 'new':
        void createTask(inheritedProjectForNewTask(currentProjectId));
        break;
      case 'goal':
        if (attachmentPolicy.goalBlocked) break;
        goalModeRevisionRef.current += 1;
        updateImageRequested(false);
        setGoalEditDraftBackup(null);
        setGoalRequested(true);
        break;
      case 'team':
        void toggleTeamView(taskId);
        break;
      case 'image':
        cancelGoalRequest();
        updateImageRequested(true);
        break;
    }
  }

  function editGoal() {
    if (goal === null || goal.status === 'active') return;
    goalModeRevisionRef.current += 1;
    updateImageRequested(false);
    setGoalEditDraftBackup(draft);
    setGoalRequested(true);
    setDraft(taskId, goal.objective);
    requestAnimationFrame(() => {
      const end = goal.objective.length;
      textareaRef.current?.setSelectionRange(end, end);
      textareaRef.current?.focus();
    });
  }

  function selectSkill(skill: SkillCatalogItem): void {
    if (useAppStore.getState().skillSelectionLoadingByTask[taskId]) return;
    const selection: TurnSkillSelection = { kind: skill.kind, ref: skill.ref };
    if (!slashMatch) return;
    const token = mentionText(
      skill.ref,
      [...skillCatalog, ...selectedSkills].map((item) => item.ref),
    );
    const suffix = draft.slice(slashMatch.end);
    const separator = suffix.startsWith(' ') ? '' : ' ';
    const next = draft.slice(0, slashMatch.start) + token + separator + suffix;
    const caret = slashMatch.start + token.length + 1;
    void setSkillSelection(taskId, [...selectedSkills, selection]);
    setDraft(taskId, next);
    setComposerCursor(caret);
    setSlashDismissedDraft(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  }

  function removeSelectedSkill(selection: TurnSkillSelection): void {
    const state = useAppStore.getState();
    if (state.skillSelectionLoadingByTask[taskId]) return;
    const current = state.skillSelectionByTask[taskId] ?? EMPTY_SKILL_SELECTION;
    const selected = current.find((item) => matchesSkillSelection(item, selection));
    if (selected === undefined) return;
    const raw = state.draftByTask[taskId] ?? '';
    let text = raw;
    for (const mention of skillMentions(raw, current).reverse()) {
      if (mention.selection === selected)
        text = text.slice(0, mention.start) + text.slice(mention.end);
    }
    void setSkillSelection(
      taskId,
      current.filter((item) => item !== selected),
    );
    if (text !== raw) setDraft(taskId, text);
    textareaRef.current?.focus({ preventScroll: true });
  }

  function selectSlashItem(item: SlashMenuItem): void {
    if (item.key.startsWith('command:')) {
      const command = SLASH_COMMANDS.find(({ id }) => `command:${id}` === item.key);
      if (command) runSlashCommand(command);
      return;
    }
    const skill = slashSkills.find(
      ({ ref }) => `skill:${ref.source}:${ref.skillId}:${ref.digest}` === item.key,
    );
    if (skill) selectSkill(skill);
  }

  function editSkillDraft(
    next: string,
    caret: number,
    mode: 'edit' | 'typed' | 'space-key' = 'edit',
  ): boolean {
    const alias =
      mode === 'edit' || useAppStore.getState().skillSelectionLoadingByTask[taskId]
        ? null
        : typedSkillAlias(next, caret, skillCatalog);
    const available =
      alias !== null &&
      skillAdditionUnavailable(alias.skill, skillRuntime, selectedSkills, teamStarted) ===
        undefined;
    if (mode === 'space-key' && (!available || next[alias.trigger] !== '$')) return false;
    if (warnedSkillDraft.current?.taskId === taskId && warnedSkillDraft.current.text !== next) {
      warnedSkillDraft.current = null;
      setTurnStartError(null);
    }
    if (available) {
      const { ref, kind } = alias.skill;
      const spelling = mentionText(
        ref,
        selectedSkills.map((selection) => selection.ref),
      );
      next = next.slice(0, alias.trigger) + spelling + next.slice(alias.trigger + alias.length);
      caret += spelling.length - alias.length;
      if (!selectedSkills.some((selection) => matchesSkillSelection(selection, alias.skill)))
        void setSkillSelection(taskId, [...selectedSkills, { ref, kind }]);
      aliasCaretRef.current = caret;
    }
    if (slashTokenAtCursor(next, caret)?.query !== slashQuery) setSlashSelection(0);
    setComposerCursor(caret);
    setDraft(taskId, next);
    return true;
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (side !== null && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }
    const { selectionStart, selectionEnd, value } = e.currentTarget;
    if (
      e.key === ' ' &&
      selectionStart === selectionEnd &&
      !e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !/[A-Za-z0-9._-]/u.test(value[selectionStart] ?? '')
    ) {
      // A physical Space can complete a Skill even when the subsequent input type is not insertText.
      const spaced = value.slice(0, selectionStart) + ' ' + value.slice(selectionStart);
      if (editSkillDraft(spaced, selectionStart + 1, 'space-key')) {
        e.preventDefault();
        return;
      }
    }
    if (
      selectionStart === selectionEnd &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === 'Backspace' || e.key === 'Delete')
    ) {
      const mention = mentions.find((m) =>
        e.key === 'Backspace' ? m.end === selectionStart : m.start === selectionStart,
      );
      if (mention) {
        e.preventDefault();
        editSkillDraft(draft.slice(0, mention.start) + draft.slice(mention.end), mention.start);
        requestAnimationFrame(() =>
          textareaRef.current?.setSelectionRange(mention.start, mention.start),
        );
        return;
      }
    }
    if (slashOpen) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissedDraft(draft);
        return;
      }
      if (slashItems.length > 0) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const direction = e.key === 'ArrowDown' ? 1 : -1;
          setSlashSelection(
            (activeSlashSelection + direction + slashItems.length) % slashItems.length,
          );
          return;
        }
        if (!e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
          e.preventDefault();
          const selected = slashItems[activeSlashSelection];
          if (selected && selected.unavailable === undefined) selectSlashItem(selected);
          return;
        }
      }
    }
    if (
      composerSubmitShortcut({
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: e.nativeEvent.isComposing,
      }) === 'submit'
    ) {
      e.preventDefault();
      handleSend();
    } else if (e.key === 'Escape' && goalRequested) {
      e.preventDefault();
      cancelGoalRequest();
    }
  }

  return (
    <div className="composer-zone">
      <div className="composer-inner">
        <QueuedList items={queued} />
        {goal !== null && (
          <GoalProgress
            goal={goal}
            waitingForWorkers={autoContinue.state?.view === 'waiting'}
            controlsPending={goalControlPending}
            resumeUnavailableReason={
              skillSelectionLoading
                ? SKILL_SELECTION_LOADING_MESSAGE
                : unavailableSkill
                  ? '使えないSkillの選択を解除してから再開してください'
                  : undefined
            }
            onPause={() => runGoalControl(() => pauseGoal(taskId))}
            onResume={() => runGoalControl(() => resumeGoal(taskId))}
            onEdit={editGoal}
            onClear={() => runGoalControl(() => clearGoal(taskId))}
          />
        )}
        {/* One matte panel: the run context strip and the input share a single surface, edge and
            shadow rather than stacking two framed boxes on top of each other. */}
        <div className="composer-panel">
          <ContextBar
            taskId={taskId}
            target={target}
            onPreviewFocusReturn={restorePreviewFocus}
            previewText={
              side === null &&
              !turnActive &&
              !webSearchRequested &&
              !goalRequested &&
              !imageRequested &&
              !localImport &&
              !githubAction &&
              !actionPolicy.primary.disabled &&
              !shouldOpenTeamCanvas(sendText, { goalRequested, imageRequested })
                ? composerMessageText(sendText, imageRequested)
                : null
            }
            previewAttachmentIds={attachmentIds}
          />
          {skillSelectionLoading && (
            <p className="composer-skill-loading" role="status">
              {SKILL_SELECTION_LOADING_MESSAGE}
            </p>
          )}
          {selectedSkillChips.length > 0 && (
            <ul className="composer-skill-list" aria-label="このタスクで使うSkill">
              {selectedSkillChips.map(({ selection, catalogItem, unavailable }) => {
                const { source, skillId, digest } = selection.ref;
                const name = catalogItem?.name ?? skillId;
                return (
                  <li
                    key={`${source}:${skillId}:${digest}`}
                    className="composer-skill-chip"
                    title={`${source}/${skillId}`}
                  >
                    <span className="composer-skill-chip-label">{name}</span>
                    {unavailable && (
                      <span className="composer-skill-chip-error">{unavailable}</span>
                    )}
                    <button
                      type="button"
                      aria-label={`Skill ${source}/${skillId} の選択を解除`}
                      className="composer-skill-remove"
                      disabled={skillSelectionLoading}
                      onClick={() => removeSelectedSkill(selection)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {aiConnectionRequired && githubAction === null && !localImport && (
            <div className="composer-ai-connection">
              <div role="status">
                <strong>AI がつながっていません</strong>
                <p>CLI を導入してログインするか、API キーを追加してください。</p>
              </div>
              <button type="button" className="cmp-chip" onClick={requestOpenProviderSettings}>
                接続を設定
              </button>
            </div>
          )}
          {githubAction !== null && (!closingIssue || githubActionHasExtras) && (
            <div className="composer-ai-connection">
              <p role="status">
                {canOmitSkillsForIssue
                  ? '選択したSkillはこのタスクに残ります。起票文だけが投稿の対象です。'
                  : githubActionHasExtras
                    ? 'GitHubに送るときは、画像やSkillを外してください。'
                    : githubAction.operation === 'write' &&
                        githubAction.input.kind === 'incomplete' &&
                        githubAction.input.action === 'issue'
                      ? '起票案または入力例を表示します。'
                      : 'フルアクセスでは確認なしでGitHubに送ります。それ以外では送信先と内容を確認できます。'}
              </p>
              {canOmitSkillsForIssue && (
                <button
                  type="button"
                  className="cmp-chip"
                  disabled={issueApprovalDisabled}
                  onClick={requestIssueApproval}
                >
                  起票に進む
                </button>
              )}
              {githubExample !== null && (
                <button
                  type="button"
                  className="cmp-chip"
                  onClick={() => {
                    setDraft(taskId, githubExample);
                    textareaRef.current?.focus();
                  }}
                >
                  入力例を使う
                </button>
              )}
            </div>
          )}
          {permissionChanging && (
            <div className="composer-permission-pending" role="status">
              {PERMISSION_CHANGE_PENDING_MESSAGE}
            </div>
          )}
          <div className="composer">
            {/* 入力の途中でも、自動で始まる前に止められるようにする。 */}
            {!turnActive && !sending && (
              <TeamAutoContinueNotice
                key={`auto-continue-${taskId}`}
                state={autoContinue.state}
                onChange={autoContinue.update}
              />
            )}
            {!turnActive &&
              !sending &&
              !sendBlocked &&
              !draft.trim() &&
              !draftAttachments.length &&
              !imageRequested &&
              !goalRequested &&
              turnActionPending === null && (
                <>
                  <ChatContinuation key={taskId} taskId={taskId} onResume={startMessage} />
                  {/* A Goal has its own resume, and a queued message starts by itself. */}
                  {(goal === null || goal.status === 'completed') &&
                    queued.length === 0 &&
                    !offersAutoContinue(autoContinue.state) &&
                    !webSearchRequested &&
                    modelQuestion?.taskId !== taskId && (
                      <ResumeTurn
                        key={`resume-${taskId}`}
                        taskId={taskId}
                        onResume={startMessage}
                        onEdit={(text) => {
                          setDraft(taskId, text);
                          requestAnimationFrame(() =>
                            textareaRef.current?.focus({ preventScroll: true }),
                          );
                        }}
                      />
                    )}
                </>
              )}
            <ResumeImagesNotice taskId={taskId} />
            {officialOffer && (
              <details
                key={officialOffer.token}
                onToggle={(event) => {
                  if (!event.currentTarget.open) setOfficialConsent(false);
                }}
              >
                <summary onClick={() => setOfficialConsent(false)}>
                  公式OpenAI APIで持続推論を使う（今回のみ）
                </summary>
                <p>
                  GPT-6.3 Astra
                  はラウンドごとに履歴を再送し、利用枠を消費して追加料金が発生します。停止してもサーバーの停止は確認できず、消費が続く場合があります。
                </p>
                <p>推論期限は24時間です。アプリは1回15分、合計30分、最大32回で打ち切ります。</p>
                <label className="official-persistent-consent">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={expired || !sendText.trim() || actionPolicy.primary.disabled}
                    onChange={({ currentTarget, nativeEvent }) => {
                      // Expanding the disclosure can put the checkbox under the same pointer.
                      const repeated = nativeEvent instanceof MouseEvent && nativeEvent.detail > 1;
                      setOfficialConsent(currentTarget.checked && !repeated);
                    }}
                  />
                  今回の追加料金に同意する
                </label>
                <button
                  type="button"
                  className="send-btn official-persistent-send"
                  disabled={!confirmed || !sendText.trim() || actionPolicy.primary.disabled}
                  onClick={() => handleSend(officialOffer.token)}
                >
                  持続推論で今回だけ送信
                </button>
                {expired && (
                  <button
                    type="button"
                    className="chip-btn official-offer-refresh"
                    onClick={() => void useAppStore.getState().loadRuntime()}
                  >
                    期限切れのため、送信条件を再取得
                  </button>
                )}
              </details>
            )}
            {slashOpen && (
              <SlashCommandMenu
                items={slashItems}
                selectedIndex={activeSlashSelection}
                onHover={setSlashSelection}
                onSelect={selectSlashItem}
              />
            )}
            {autoSkillCount > 0 && (
              <div className="composer-skill-status">
                <span aria-label="AI自動選択候補">自動選択の候補 {autoSkillCount}件</span>
              </div>
            )}
            {draftAttachments.length > 0 && (
              <AttachmentDraftList
                taskId={taskId}
                attachments={draftAttachments}
                busy={attachmentBlocked}
                removeRefs={attachmentRemoveRefs}
                onRemove={(attachmentId) => void handleRemoveAttachment(attachmentId)}
                errorId={attachmentErrorId}
                status={attachmentDraftStatus({
                  turnActive,
                  goalRequested,
                  capabilityStatus: attachmentCapability?.status ?? 'pending',
                  capabilityReason:
                    attachmentCapability?.reason ?? '画像添付の準備状況を確認中です',
                })}
              />
            )}
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {attachmentAnnouncement ?? ''}
            </div>
            {attachmentError && (
              <div id={attachmentErrorId} className="composer-attachment-error" role="alert">
                {attachmentError}
              </div>
            )}
            {attachmentBlocked && (
              <div className="composer-attachment-error" role="status">
                {attachmentBusy || attachmentReconciliation?.status === 'loading'
                  ? '画像を準備しています。完了してから送信できます。'
                  : '画像の状態を確認できません。再読み込みしてから送信してください。'}
                {attachmentReconciliation && (
                  <button
                    type="button"
                    className="cmp-chip"
                    disabled={attachmentReconciliation.status === 'loading'}
                    onClick={() => void refreshDraftAttachments(taskId)}
                  >
                    画像の状態を再読み込み
                  </button>
                )}
              </div>
            )}
            {persistentAccepted && turn?.status === 'running' ? (
              <div role="status">持続モードを指定・CLI受付</div>
            ) : persistentSelected ? (
              <div role="status">次の直接送信のみ持続モードを指定</div>
            ) : null}
            {webSearchRequested && (
              <div>
                <button
                  type="button"
                  className="cmp-chip goal-armed"
                  aria-label="Web検索を解除"
                  onClick={() => {
                    setSearchSelection(null);
                    textareaRef.current?.focus();
                  }}
                >
                  今回のみ Web 検索を使う <X size={14} />
                </button>
                <small>送信前に検索先と検索語を確認します。選択IDの補足とは併用できません。</small>
                {searchConflict && (
                  <div className="composer-operation-error" role="alert">
                    {searchConflict}
                  </div>
                )}
              </div>
            )}
            {operationError && (
              <div className="composer-operation-error" role="alert">
                {operationError}
              </div>
            )}
            <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {turnActionPending === 'queue'
                ? 'キューに追加しています'
                : turnActionPending === 'interrupt'
                  ? '現在の実行を停止して送信しています'
                  : turnActionPending === 'cancel' || turn?.status === 'canceling'
                    ? '実行を停止しています'
                    : ''}
            </div>
            {inputHintId && (
              <div id={inputHintId} className="sr-only" aria-hidden="true">
                {inputPlaceholder}
              </div>
            )}
            <div
              ref={editorRef}
              className="composer-editor"
              data-image-drop-task={imageDropAvailable ? taskId : undefined}
              data-image-drop-selection={imageDropSelection}
              data-image-drop-highlighted={imageDropHighlighted ? '' : undefined}
              onDragEnter={handleImageDragOver}
              onDragOver={handleImageDragOver}
              onDragLeave={handleImageDragLeave}
              onDrop={handleImageDrop}
            >
              {mentions.length > 0 && !composing && (
                <div
                  ref={mirrorRef}
                  className="composer-input composer-input-mirror"
                  aria-hidden="true"
                >
                  {mentions.map((m, i) => (
                    <Fragment key={m.start}>
                      {draft.slice(i === 0 ? 0 : mentions[i - 1]!.end, m.start)}
                      <span className="composer-skill-mention">{draft.slice(m.start, m.end)}</span>
                    </Fragment>
                  ))}
                  {draft.slice(mentions[mentions.length - 1]!.end)}
                  {'\u200b'}
                </div>
              )}
              <textarea
                ref={textareaRef}
                className={
                  mentions.length && !composing
                    ? 'composer-input composer-input-highlighted'
                    : 'composer-input'
                }
                onCompositionStart={(event) => setCompositionDraft(event.currentTarget.value)}
                onCompositionEnd={(event) => {
                  setCompositionDraft(null);
                  editSkillDraft(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart,
                    event.data && event.currentTarget.value !== storedDraft ? 'typed' : 'edit',
                  );
                }}
                onScroll={(event) => syncMirrorScroll(event.currentTarget)}
                data-testid="composer-textarea"
                rows={1}
                placeholder={inputPlaceholder}
                value={draft}
                disabled={sending}
                onChange={(e) => {
                  const nextDraft = e.target.value;
                  const nextCursor = e.target.selectionStart;
                  if (
                    composing ||
                    (e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing)
                  ) {
                    setCompositionDraft(nextDraft);
                    setComposerCursor(nextCursor);
                  } else {
                    editSkillDraft(
                      nextDraft,
                      nextCursor,
                      e.nativeEvent instanceof InputEvent &&
                        e.nativeEvent.inputType === 'insertText'
                        ? 'typed'
                        : 'edit',
                    );
                  }
                }}
                onClick={(event) => setComposerCursor(event.currentTarget.selectionStart)}
                onKeyUp={(event) => setComposerCursor(event.currentTarget.selectionStart)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                aria-label="メッセージ入力"
                aria-describedby={inputDescription}
                aria-autocomplete="list"
                aria-controls={slashOpen ? 'composer-slash-commands' : undefined}
                aria-activedescendant={
                  slashOpen && slashItems[activeSlashSelection]
                    ? `slash-item-${slashItems[activeSlashSelection].key}`
                    : undefined
                }
              />
            </div>
            <div className="composer-row">
              <PlusMenu
                searchItem={
                  supplementKey && searchApi?.eligibility
                    ? {
                        id: 'web-search',
                        label: 'Web検索',
                        icon: <Search size={14} />,
                        description: '今回の質問だけWebで検索する',
                        unavailableReason:
                          searchReason ??
                          (webSearchRequested ? '今回の検索を選択済みです。' : undefined),
                        onSelect: () => {
                          setModelQuestion(null);
                          setSearchSelection({ taskId, key: supplementKey });
                          setTurnStartError(null);
                          textareaRef.current?.focus();
                        },
                      }
                    : null
                }
                capabilityReason={
                  attachmentBlocked
                    ? '画像の準備が完了してから追加してください'
                    : (attachmentPolicy.attachUnavailableReason ?? '')
                }
                attachmentSupported={attachmentPolicy.attachSupported && !attachmentBlocked}
                errorId={attachmentErrorId}
                triggerRef={plusTriggerRef}
                onRequestAttachment={() => void pickDraftAttachment(taskId)}
                onRetryAttachmentCapability={
                  (attachmentCapability?.retryable || attachmentDropRetry) &&
                  !turnActive &&
                  !attachmentBlocked
                    ? () => void refreshDraftAttachments(taskId)
                    : undefined
                }
                onRequestImage={() => {
                  cancelGoalRequest();
                  updateImageRequested(true);
                }}
              />
              <PermissionChip taskId={taskId} />
              {goalRequested && (
                <button
                  type="button"
                  className="cmp-chip goal-armed"
                  data-testid="composer-goal-armed"
                  title="次の送信内容でGoalを開始します。クリックで取り消し"
                  onClick={cancelGoalRequest}
                >
                  <Target size={14} /> Goal <X size={14} />
                </button>
              )}
              {!goalRequested && goalDraftRecovered && (
                <button
                  type="button"
                  className="cmp-chip"
                  disabled={
                    goalControlPending ||
                    attachmentBlocked ||
                    attachmentPolicy.goalBlocked ||
                    turnActive
                  }
                  title="この入力をGoalに戻します。開始するには送信してください"
                  onClick={() => {
                    if (attachmentDraftIsUnresolved(useAppStore.getState(), taskId)) return;
                    goalModeRevisionRef.current += 1;
                    setDraft(taskId, draft);
                    updateImageRequested(false);
                    setGoalEditDraftBackup(null);
                    setGoalRequested(true);
                    textareaRef.current?.focus({ preventScroll: true });
                  }}
                >
                  Goalとして再試行
                </button>
              )}
              {imageRequested && (
                <button
                  type="button"
                  className="cmp-chip imagegen-armed"
                  data-testid="composer-imagegen-armed"
                  title="この送信で画像生成を呼び出します。クリックで取り消し"
                  onClick={() => updateImageRequested(false)}
                >
                  画像生成 <X size={14} />
                </button>
              )}
              <div className="composer-run-controls" data-testid="composer-run-controls">
                {/* One AI control, not two: under V2 the picker names a connection *and* a model in a
                  single choice, so a separate Runtime chip would be a second, coarser control over
                  the same decision — and one the picker deliberately cannot read. With the flag
                  off the pair is exactly what it was.

                  The picker is keyed by Task: its local state (the open popup, the typed search,
                  the loaded page window, the display name of the row just chosen) all belongs to
                  one Task, so switching Tasks remounts it rather than adjusting that state during
                  render. */}
                {modelPickerV2 ? (
                  <ModelPickerV2 key={taskId} taskId={taskId} footer={<ModelEffortSettings />} />
                ) : (
                  <>
                    <RuntimeChip />
                    <ModelChip />
                  </>
                )}
                {MODEL_SUPPLEMENT_ENABLED &&
                  window.sprintCoder?.modelSupplement &&
                  supplementKey &&
                  !persistentSelected &&
                  !turnActive &&
                  !goalRequested &&
                  !imageRequested &&
                  !selectedSkills.length &&
                  !draftAttachments.length && (
                    <label>
                      <input
                        type="checkbox"
                        disabled={sending || webSearchRequested}
                        checked={supplementSelected}
                        onChange={(event) =>
                          setModelQuestion(
                            event.target.checked ? { taskId, key: supplementKey } : null,
                          )
                        }
                      />
                      選択IDを添える（今回のみ・ツールなし）
                    </label>
                  )}
                <ComposerActionButtons
                  policy={
                    goalRequested && actionPolicy.primary.kind === 'send'
                      ? {
                          ...actionPolicy,
                          primary: {
                            ...actionPolicy.primary,
                            label: 'Goalを開始',
                            title: 'Goalを開始',
                          },
                        }
                      : actionPolicy
                  }
                  onPrimary={handlePrimaryAction}
                  onInterrupt={handleInterrupt}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      {toast && (
        <div className="surface-toast" role="status" onClick={dismissToast}>
          {toast.message}
        </div>
      )}
    </div>
  );
}

function GoalProgress({
  goal,
  waitingForWorkers,
  controlsPending,
  resumeUnavailableReason,
  onPause,
  onResume,
  onEdit,
  onClear,
}: {
  goal: GoalSummary;
  waitingForWorkers: boolean;
  controlsPending: boolean;
  resumeUnavailableReason: string | undefined;
  onPause: () => void;
  onResume: () => void;
  onEdit: () => void;
  onClear: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (goal.status !== 'active') return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [goal.status]);
  const liveSeconds =
    goal.status === 'active'
      ? Math.max(0, Math.floor((now - new Date(goal.updatedAt).getTime()) / 1000))
      : 0;
  const elapsed = goal.timeUsedSeconds + liveSeconds;
  const statusLabel =
    goal.status === 'active'
      ? '実行中'
      : goal.status === 'paused'
        ? waitingForWorkers
          ? '担当の作業待ち'
          : '一時停止中'
        : goal.status === 'waiting'
          ? '入力待ち'
          : goal.status === 'completed'
            ? '完了'
            : 'ブロック中';

  return (
    <section
      className="goal-progress"
      data-status={goal.status}
      aria-label={`Goal: ${statusLabel}`}
      aria-busy={controlsPending}
    >
      <div className="goal-progress-mark" aria-hidden="true">
        <Target size={16} />
      </div>
      <div className="goal-progress-copy">
        <div className="goal-progress-title-row">
          <span className="goal-progress-label">Goal</span>
          <span className="goal-progress-status" aria-live="polite">
            <span className="goal-progress-dot" aria-hidden="true" />
            {statusLabel}
          </span>
          <span className="goal-progress-time">{formatGoalDuration(elapsed)}</span>
          {(goal.tokenBudget !== null || goal.tokensUsed > 0) && (
            <span className="goal-progress-usage">
              {goal.tokensUsed.toLocaleString()}
              {goal.tokenBudget === null ? '' : ` / ${goal.tokenBudget.toLocaleString()}`} tokens
            </span>
          )}
        </div>
        <p title={goal.objective}>{goal.objective}</p>
        {goal.report && (
          <details className="goal-report">
            <summary>
              {goal.report.status === 'achieved'
                ? '達成根拠'
                : goal.report.status === 'waiting'
                  ? '返答が必要な内容'
                  : '進捗・理由'}
            </summary>
            <div>{goal.report.summary}</div>
            {goal.report.status === 'continue' && <div>次の作業：{goal.report.next}</div>}
          </details>
        )}
        {goal.status === 'waiting' && <small>このタスクに返信するとGoalを再開します。</small>}
      </div>
      <div className="goal-progress-actions">
        {(goal.status === 'active' || goal.status === 'waiting') && (
          <button
            type="button"
            onClick={onPause}
            disabled={controlsPending}
            aria-label="Goalを一時停止"
            title="一時停止"
          >
            <Pause size={14} />
          </button>
        )}
        {goal.status !== 'active' && (
          <button
            type="button"
            onClick={onResume}
            disabled={controlsPending || resumeUnavailableReason !== undefined}
            aria-label="Goalを再開"
            title={resumeUnavailableReason ?? '再開'}
          >
            <Play size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={onEdit}
          disabled={controlsPending || goal.status === 'active'}
          aria-label="Goalを編集"
          title={goal.status === 'active' ? '一時停止してから編集できます' : '編集'}
        >
          <Pencil size={14} />
        </button>
        <button
          type="button"
          onClick={onClear}
          disabled={controlsPending}
          aria-label="Goalを解除"
          title="解除"
        >
          <Trash size={14} />
        </button>
      </div>
    </section>
  );
}

function formatGoalDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}秒`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

// Legacy runtime selector for environments that expose the runtime settings bridge.
function RuntimeChip() {
  const runtimeSupported =
    typeof window !== 'undefined' && typeof window.sprintCoder?.settings?.getRuntime === 'function';
  const runtime = useAppStore((s) => s.runtime);
  const setRuntime = useAppStore((s) => s.setRuntime);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  if (!runtimeSupported) return null;

  function choose(kind: RuntimeKind) {
    if (runtimeReadinessOf(kind, runtime) !== 'ready') return;
    setOpen(false);
    if (kind !== runtime.kind) void setRuntime(kind);
  }

  return (
    <div
      className="runtime-chip-wrap"
      ref={wrapRef}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      <button
        data-testid="runtime-selector"
        type="button"
        className="cmp-chip runtime-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="Runtimeを選択"
      >
        {RUNTIME_LABEL[runtime.kind]}
      </button>
      {open && (
        <div className="runtime-menu" role="menu" aria-label="Runtime選択">
          {RUNTIME_KINDS.map((kind) => {
            const disabled = runtimeReadinessOf(kind, runtime) !== 'ready';
            return (
              <button
                data-testid={`runtime-option-${kind}`}
                key={kind}
                type="button"
                role="menuitemradio"
                aria-checked={runtime.kind === kind}
                className={`runtime-menu-item${runtime.kind === kind ? ' active' : ''}`}
                disabled={disabled}
                title={
                  disabled && kind !== 'mock'
                    ? (runtimeReadinessHint(
                        kind,
                        runtimeReadinessOf(kind, runtime),
                        runtimeCliFoundOf(kind, runtime),
                      ) ?? undefined)
                    : undefined
                }
                onClick={() => choose(kind)}
              >
                <span className="runtime-menu-title">{RUNTIME_LABEL[kind]}</span>
                <span className="runtime-menu-desc">{RUNTIME_DESC[kind]}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ModelChip() {
  const runtime = useAppStore((s) => s.runtime);
  const setModel = useAppStore((s) => s.setModel);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const supported =
    typeof window !== 'undefined' && typeof window.sprintCoder?.settings?.setModel === 'function';
  const enabled =
    supported && runtime.kind !== 'mock' && runtimeReadinessOf(runtime.kind, runtime) === 'ready';
  const selected = runtime.models.find(({ id }) => id === runtime.model) ?? {
    id: runtime.model,
    displayName: runtime.model,
    description: '',
  };

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  function choose(model: string) {
    setOpen(false);
    if (model !== runtime.model) void setModel(model);
  }

  return (
    <div
      className="runtime-chip-wrap"
      ref={wrapRef}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          setOpen(false);
        }
      }}
    >
      <button
        data-testid="model-selector"
        type="button"
        className="cmp-chip runtime-chip model-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!enabled}
        onClick={() => setOpen((value) => !value)}
        title={
          enabled
            ? runtime.kind === 'claude' && runtime.resolvedModel
              ? `Modelを選択（直近のTurnで実際に使用: ${runtime.resolvedModel}）`
              : 'Modelを選択'
            : runtime.kind === 'mock'
              ? 'CLI Runtime選択時にモデルを変更できます'
              : (runtimeReadinessHint(
                  runtime.kind,
                  runtimeReadinessOf(runtime.kind, runtime),
                  runtimeCliFoundOf(runtime.kind, runtime),
                ) ?? undefined)
        }
      >
        {selected.displayName}
      </button>
      {open && (
        <div className="runtime-menu model-menu">
          <div role="menu" aria-label="Model選択">
            {runtime.models.map((model) => (
              <button
                data-testid={`model-option-${model.id}`}
                key={model.id}
                type="button"
                role="menuitemradio"
                aria-checked={runtime.model === model.id}
                className={`runtime-menu-item${runtime.model === model.id ? ' active' : ''}`}
                onClick={() => choose(model.id)}
              >
                <span className="runtime-menu-title">{model.displayName}</span>
                <span className="runtime-menu-desc">{model.description}</span>
              </button>
            ))}
          </div>
          <ModelEffortSettings />
        </div>
      )}
    </div>
  );
}

type EffortChoice = { id: string; label: string; description: string };

/** Title-cases a level id the app has no curated label for, so a level a future CLI adds still
 * renders as a name rather than a raw slug. `xhigh` keeps the hyphenated form used above. */
function effortLabel(id: string): string {
  return (
    EFFORT_LABEL[id as ClaudeEffort] ??
    (id === 'ultra' ? 'Ultra' : id.replace(/^./, (c) => c.toUpperCase()))
  );
}

/**
 * The levels offered for the active Runtime, and why the chip is disabled when it is.
 *
 * The two providers do not share a value space (issue #6). Claude's set is fixed and verified
 * against `claude --help` plus the `ultracode` probe. Codex's is per-model and published by the CLI
 * in models_cache.json, so it is read off the selected model rather than hardcoded — GPT-5.6-Sol
 * advertises `max`/`ultra` and GPT-5.5 does not, and offering a level the model has not advertised
 * fails the whole turn with an API 400 rather than falling back.
 */
function effortChoicesFor(runtime: RuntimeState): {
  choices: EffortChoice[];
  selected: string;
  disabledReason: string | null;
} {
  if (runtime.kind === 'claude') {
    if (runtime.claudeReadiness !== 'ready')
      return {
        choices: [],
        selected: runtime.effort,
        disabledReason: 'Claude CLIが利用できません',
      };
    return {
      choices: EFFORT_LEVELS.map((id) => ({
        id,
        label: EFFORT_LABEL[id],
        description: EFFORT_DESC[id],
      })),
      selected: runtime.effort,
      disabledReason: null,
    };
  }
  if (runtime.kind === 'codex') {
    if (runtime.codexReadiness !== 'ready')
      return { choices: [], selected: '', disabledReason: 'Codex CLIが利用できません' };
    const model = runtime.models.find(({ id }) => id === runtime.model);
    const efforts = model?.efforts?.filter(({ id }) => id !== 'persistent') ?? [];
    if (efforts.length === 0)
      return {
        choices: [],
        selected: '',
        // The `auto` sentinel is the common case here: the CLI picks the concrete model itself, so
        // there is no advertised level set to choose from and its own default applies.
        disabledReason:
          runtime.model === 'auto'
            ? 'モデルをAuto以外にすると、考える深さを変えられます'
            : 'このモデルは、考える深さを選べません',
      };
    return {
      choices: efforts.map(({ id, description }) => ({
        id,
        label: effortLabel(id),
        description,
      })),
      // '' means nothing is persisted, in which case the level actually in force is the model's own
      // advertised default — so showing that is accurate, not a guess.
      selected:
        (runtime.codexEffort === 'persistent' ? '' : runtime.codexEffort) ||
        (model?.defaultEffort === 'persistent' ? efforts[0]?.id : model?.defaultEffort) ||
        '',
      disabledReason: null,
    };
  }
  return {
    choices: [],
    selected: '',
    disabledReason: 'CodexかClaudeのモデルを選んでいる時に、考える深さを変えられます',
  };
}

// A model's reasoning options live with the model, not on the main composer toolbar.
function ModelEffortSettings() {
  const runtime = useAppStore((s) => s.runtime);
  const setEffort = useAppStore((s) => s.setEffort);
  const setCodexEffort = useAppStore((s) => s.setCodexEffort);
  const taskId = useAppStore((s) => s.selectedTaskId);
  const token = useAppStore((s) => s.persistentToken);
  const setPersistent = useAppStore((s) => s.setPersistent);
  const busy = useAppStore(
    (s) =>
      taskId &&
      (s.sendingByTask[taskId] ||
        ['running', 'canceling'].includes(s.turnByTask[taskId]?.status ?? '')),
  );
  const supported =
    (runtime.kind === 'claude' && typeof window.sprintCoder?.settings?.setEffort === 'function') ||
    (runtime.kind === 'codex' &&
      typeof window.sprintCoder?.settings?.setCodexEffort === 'function');
  const { choices, selected, disabledReason } = effortChoicesFor(runtime);
  const enabled = supported && choices.length > 0 && disabledReason === null;
  const selectedChoice = choices.find(({ id }) => id === selected);

  if (runtime.kind !== 'claude' && runtime.kind !== 'codex') return null;

  return (
    <div className="model-effort-settings">
      {runtime.kind === 'codex' &&
        runtime.model === 'gpt-6.3-astra' &&
        runtime.codexReadiness === 'ready' &&
        runtime.persistentOffer?.taskId === taskId &&
        runtime.models
          .find((m) => m.id === runtime.model)
          ?.efforts?.some((e) => e.id === 'persistent') && (
          <label className="persistent-effort-option">
            <input
              type="checkbox"
              disabled={!!busy}
              checked={!!token}
              onChange={(e) => setPersistent(e.currentTarget.checked)}
            />
            次の直接送信のみ持続モード（利用枠の消費が増えることがあります）
          </label>
        )}
      <label className="model-effort-label">
        <span>考える深さ</span>
        <select
          data-testid="effort-selector"
          value={selectedChoice?.id ?? ''}
          onChange={(event) => {
            const effort = event.currentTarget.value;
            if (!enabled || effort === selected || !choices.some(({ id }) => id === effort)) return;
            if (runtime.kind === 'claude') void setEffort(effort as ClaudeEffort);
            else void setCodexEffort(effort);
          }}
          disabled={!enabled || !!token}
        >
          {selectedChoice === undefined && <option value="">自動</option>}
          {choices.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p>
        {enabled ? selectedChoice?.description : (disabledReason ?? '考える深さは変えられません')}
      </p>
    </div>
  );
}

// Composer plus menu (issue #13). Replaces the permanently-`disabled` paperclip button, which
// advertised an affordance the app did not have; attachment becomes one entry in this menu instead,
// so there is nothing left for a standalone clip button to mean.
//
// Items the app cannot honour yet are shown and announced unavailable with the reason, matching how
// the Runtime/Effort chips already treat an unusable option — hiding them would leave the user
// wondering whether the feature exists at all.
function PlusMenu({
  searchItem,
  attachmentSupported,
  capabilityReason,
  errorId,
  triggerRef,
  onRequestAttachment,
  onRetryAttachmentCapability,
  onRequestImage,
}: {
  searchItem: ComposerMenuItem | null;
  attachmentSupported: boolean;
  capabilityReason: string;
  errorId?: string | undefined;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onRequestAttachment: () => void;
  onRetryAttachmentCapability?: (() => void) | undefined;
  onRequestImage: () => void;
}) {
  const runtime = useAppStore((s) => s.runtime);

  const items: ComposerMenuItem[] = [
    {
      id: 'attach',
      label: '画像を添付',
      description: 'この送信にPNG・JPEG・WebP画像を添える',
      icon: <Paperclip size={14} />,
      ...(attachmentSupported
        ? { onSelect: onRequestAttachment }
        : { unavailableReason: capabilityReason }),
    },
    {
      id: 'imagegen',
      label: '画像を生成',
      description: '次の送信でCodexの画像生成を呼び出す',
      icon: <Plus size={14} />,
      // Codex-only: `$imagegen` is a Codex CLI facility with no Claude equivalent.
      ...(runtime.kind === 'codex' && runtime.codexReadiness === 'ready'
        ? { onSelect: onRequestImage }
        : {
            unavailableReason:
              runtime.kind === 'codex'
                ? 'Codex CLIが見つかりません'
                : 'Codex Runtime選択時に画像生成を使えます',
          }),
    },
  ];

  if (searchItem) items.push(searchItem);
  if (onRetryAttachmentCapability !== undefined) {
    items.splice(1, 0, {
      id: 'retry-attachment-capability',
      label: '画像添付の対応を再確認',
      description: '選択中のモデルが画像入力に対応しているか確認する',
      icon: <RefreshCw size={14} />,
      onSelect: onRetryAttachmentCapability,
    });
  }

  return (
    <ComposerMenu
      items={items}
      triggerTestId="composer-plus"
      triggerLabel="操作を追加"
      menuLabel="Composerの操作"
      triggerIcon={<Plus size={16} />}
      externalTriggerRef={triggerRef}
      triggerAriaDescribedBy={errorId}
    />
  );
}

function formatAttachmentBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.ceil(byteLength / 1024)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}

const EMPTY_ATTACHMENTS: ImageAttachmentMetadata[] = [];
export function directTurnAttachmentIds(attachments: readonly ImageAttachmentMetadata[]): string[] {
  return attachments.map(({ id }) => id);
}

/**
 * The line under the draft tiles, which states what will happen to these images on the next send.
 *
 * It tracks the same conditions as `attachmentInteractionPolicy`: whenever `sendBlocked` is false
 * the copy has to say the images will be sent, or a pasted image reads as one the app is going to
 * ignore.
 */
export function attachmentDraftStatus(input: {
  turnActive: boolean;
  goalRequested: boolean;
  capabilityStatus: 'pending' | 'supported' | 'unsupported';
  capabilityReason: string;
}): string {
  if (input.turnActive)
    return '画像添付は実行中のTurnにはキュー追加できません。完了後に送信してください';
  if (input.goalRequested) return 'Goal入力中は画像を送信できません。Goalを取り消すと送信できます';
  if (input.capabilityStatus !== 'supported')
    return `${input.capabilityReason}。画像を削除すると通常のメッセージを送信できます`;
  return '送信するとこの画像が参照されます';
}

function carriesDroppedFiles(transfer: DataTransfer): boolean {
  return (
    transfer.types.includes('Files') ||
    Array.from(transfer.items).some((item) => item.kind === 'file')
  );
}

function mayCarryDroppedImage(transfer: DataTransfer): boolean {
  const files = Array.from(transfer.items).filter((item) => item.kind === 'file');
  return files.length === 0 || files.some(({ type }) => type === '' || type.startsWith('image/'));
}

export function attachmentInteractionPolicy(input: {
  draftCount: number;
  turnActive: boolean;
  goalRequested: boolean;
  capabilityStatus: 'pending' | 'supported' | 'unsupported';
  capabilityReason: string;
}): {
  sendBlocked: boolean;
  goalBlocked: boolean;
  attachSupported: boolean;
  attachUnavailableReason: string | null;
} {
  const attachUnavailableReason = input.turnActive
    ? 'Turn実行中は画像を追加できません'
    : input.goalRequested
      ? 'Goal入力中は画像を追加できません'
      : input.capabilityStatus !== 'supported'
        ? input.capabilityReason
        : null;
  return {
    sendBlocked:
      input.draftCount > 0 &&
      (input.turnActive || input.goalRequested || input.capabilityStatus !== 'supported'),
    goalBlocked: input.draftCount > 0,
    attachSupported: attachUnavailableReason === null,
    attachUnavailableReason,
  };
}

type FocusTarget = Pick<HTMLElement, 'focus'>;

export function focusAfterAttachmentRemoval(input: {
  nextId: string | undefined;
  previousId: string | undefined;
  removeRefs: ReadonlyMap<string, FocusTarget>;
  plusTrigger: FocusTarget | null;
  textarea: FocusTarget | null;
}): void {
  const target =
    (input.nextId ? input.removeRefs.get(input.nextId) : undefined) ??
    (input.previousId ? input.removeRefs.get(input.previousId) : undefined) ??
    input.plusTrigger ??
    input.textarea;
  target?.focus({ preventScroll: true });
}

function attachmentDraftLabel(attachment: ImageAttachmentMetadata): string {
  return `${attachment.fileName} · ${attachment.mimeType.replace('image/', '').toUpperCase()} · ${formatAttachmentBytes(attachment.byteLength)}`;
}

/**
 * Bytes stay in Main; this asks it for a downscaled copy and builds a `data:` URL from the base64
 * it returns — never a path or an http(s) URL, so showing a thumbnail can neither read the
 * filesystem nor issue a request (the rule GeneratedImageCard follows for the same reason).
 */
function AttachmentThumbnail({
  taskId,
  attachment,
}: {
  taskId: string;
  attachment: ImageAttachmentMetadata;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  useEffect(() => {
    const preview = window.sprintCoder?.attachments?.preview;
    if (typeof preview !== 'function') return;
    let cancelled = false;
    void preview({ taskId, attachmentId: attachment.id })
      .then((image) => {
        if (!cancelled) setDataUrl(`data:${image.mimeType};base64,${image.base64}`);
      })
      // A thumbnail that cannot be rendered falls back to the placeholder below. The attachment
      // itself is unaffected, so this is not surfaced as an attachment error.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [taskId, attachment.id]);

  if (dataUrl === null)
    return (
      <span className="composer-attachment-thumb placeholder" aria-hidden="true">
        <Paperclip size={16} />
      </span>
    );
  return (
    <img
      className="composer-attachment-thumb"
      data-testid="composer-attachment-thumbnail"
      src={dataUrl}
      alt=""
    />
  );
}

export function AttachmentDraftList({
  taskId,
  attachments,
  busy,
  removeRefs,
  onRemove,
  status,
  errorId,
}: {
  taskId: string;
  attachments: readonly ImageAttachmentMetadata[];
  busy: boolean;
  removeRefs: RefObject<Map<string, HTMLButtonElement>>;
  onRemove: (attachmentId: string) => void;
  status: string;
  errorId?: string | undefined;
}) {
  return (
    <div className="composer-attachments" aria-label="この送信に添付する画像">
      <div className="composer-attachment-scope">参照範囲: この送信のみ</div>
      <div className="composer-attachment-list">
        {attachments.map((attachment) => (
          <div
            className="composer-attachment-chip"
            key={attachment.id}
            data-testid="composer-attachment"
            title={attachmentDraftLabel(attachment)}
          >
            <AttachmentThumbnail taskId={taskId} attachment={attachment} />
            {/* The tile is the image itself, as in the picker preview. Name, media type, and size
                stay in the accessible name and the tooltip so nothing is lost to sighted keyboard
                or screen-reader users. */}
            <span className="sr-only">{attachmentDraftLabel(attachment)}</span>
            <button
              ref={(node) => {
                if (node) removeRefs.current.set(attachment.id, node);
                else removeRefs.current.delete(attachment.id);
              }}
              type="button"
              className="composer-attachment-remove"
              aria-label={`${attachment.fileName}を削除`}
              aria-describedby={errorId}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) onRemove(attachment.id);
              }}
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="composer-attachment-status" role="status">
        {status}
      </div>
    </div>
  );
}

function QueuedList({ items }: { items: QueuedInput[] }) {
  if (items.length === 0) return null;
  return (
    <div className="queued-list" aria-label="キュー投入済みの入力">
      {items.map((item) => (
        <div key={item.ordinal} className="queued-item" data-testid="queued-item">
          <span className="queued-ordinal">#{item.ordinal}</span>
          <span className="queued-text">{item.text}</span>
        </div>
      ))}
    </div>
  );
}
