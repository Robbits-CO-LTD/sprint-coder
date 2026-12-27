import {
  mainTurnFailureReasonSchema,
  type TurnFailureReason,
  type ModelSupplementRows,
  type WebSearchHistoryRows,
} from '@sprint-coder/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApprovalSummary,
  AutoPermissionDecision,
  ChatMessage,
  ShownImage,
  TeamActivitySummary,
  TeamDetail,
  TeamExecutionSummary,
  TurnDiff,
  TurnDiffEntry,
} from '../../types/sprint-coder';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../store/appStore';
import { createTailFollower, isPinnedToBottom } from '../../lib/scroll-follow';
import { groupActivatedSkillsByTurn } from '../../lib/activated-skill-names';
import { groupActivitiesByMessage } from '../../lib/team-activity-display';
import {
  describeExecution,
  executionStateLabel,
  latestExecutionForWorker,
  stoppedExecutionReason,
  workerWorkPhase,
  workerStatusLabel,
  WORK_PHASE_LABELS,
} from '../../lib/team-execution-display';
import { TeamActivityCard, TeamActivityGroup } from '../TeamActivityCard';
import { ArrowDown } from '../icons';
import { MessageBubble, OrderedReply } from '../MessageBubble';
import { RunCard } from '../RunCard';
import { ApprovalCard } from '../ApprovalCard';
import { timelineOrder } from './Timeline.order';
import { usePersistentHistoryRead } from '../usePersistentHistoryEntries';
import { TurnAnnouncement } from './TurnAnnouncement';
import { ModelIdComparison } from './ModelIdComparison';
import { useTurnModelComparisons } from './useTurnModelComparisons';
import { CommandCard } from '../CommandCard';
import { ApprovalAuditRow, ApprovalCanceledRow } from '../ApprovalAuditRow';
import { AutoDecisionAuditGroup } from '../AutoDecisionAuditRow';
import { TurnDiffCard } from '../TurnDiffCard';
import { GeneratedImageCard, MissingGeneratedImageNotice } from '../GeneratedImageCard';
import { ShownImageCard } from '../ConversationImage';
import { FileChangeCard } from '../FileChangeCard';
import { IMAGEGEN_PREFIX } from './imagegen';
import { useLiveFileEdits } from '../../lib/useLiveFileEdits';
import {
  summarizeRuntimeChanges,
  type WorkspaceChangeSummary,
} from '../../lib/workspace-change-summary';
import { StageStart } from '../LiveStage/StageStart';
import { GraphTaskContext } from '../GraphTaskContext';
import { InlineGraphCard } from '../InlineGraphCard';
import { requestOpenProviderSettings } from '../../lib/settings-navigation';
import { hasKnownGraphAnchor } from '../../lib/graph-anchor';
import { taskHasEffectiveWorkspaceRoot } from '../../lib/effective-workspace-root';
import { WorkspaceFolderButton } from './WorkspaceFolderButton';
import { externalCliFailureDetail } from '../../../cli-failure-detail';
import { TURN_FAILURE_TEXT, TURN_FAILURE_UNRECORDED_TEXT } from '../../lib/turn-failure-text';
import {
  PERSISTENT_DEADLINE_TEXT,
  trustedPersistentOutcomes,
  type PersistentEndOutcome,
} from '../../lib/persistent-outcome';

const NO_MESSAGES: ChatMessage[] = [];
const NO_SUPPLEMENTS: ModelSupplementRows = [];
const NO_SEARCHES: WebSearchHistoryRows = [];
type SearchRow = WebSearchHistoryRows[number];
type SeparateRow = ModelSupplementRows[number] | SearchRow;
const SEARCH_STATUS = {
  pending: '検索・回答中',
  completed: '完了',
  search_only: '検索のみ完了',
  blocked: '未実行',
  failed: '失敗',
  budget_exceeded: '入力上限超過',
  canceled: '停止しました',
  interrupted: '中断しました',
} satisfies Record<SearchRow['state'], string>;
const READ_STATUS = { succeeded: '取得成功', failed: '取得失敗', pending: '取得中' };

function WebSearchResult({ item }: { item: SearchRow }) {
  const pending = item.state === 'pending';
  return (
    <section
      aria-label="Web検索の結果"
      style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
    >
      <p>{item.question}</p>
      <p>
        <strong>検索語</strong> {item.query}
      </p>
      {item.endpointUrl && (
        <p>
          <strong>検索先</strong> {item.endpointUrl}
        </p>
      )}
      <p className="sys-notice">{SEARCH_STATUS[item.state]}</p>
      {item.reasonMessage && <p>{item.reasonMessage}</p>}
      {item.nextAction && (
        <p>
          <strong>次の操作</strong> {item.nextAction}
        </p>
      )}
      {item.candidates.length > 0 && (
        <section aria-label="検索候補">
          <h4>検索候補</h4>
          <ul>
            {item.candidates.map((candidate, i) => (
              <li key={i}>
                <strong>{candidate.title}</strong> {candidate.href}
                <p>{candidate.snippet}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {item.reads.length > 0 && (
        <section aria-label="参照したページ">
          <h4>参照したページ</h4>
          <ul>
            {item.reads.map((read) => (
              <li key={read.referenceId}>
                <strong>{READ_STATUS[read.status]}</strong> {read.referenceId} {read.url}
              </li>
            ))}
          </ul>
        </section>
      )}
      {item.answer && <p>{item.answer}</p>}
      {!pending && item.verifiedSources.length > 0 && (
        <section aria-label="出典（取得記録と照合済み）">
          <h4>出典（取得記録と照合済み）</h4>
          <ol>
            {item.verifiedSources.map((source) => (
              <li key={source.referenceId}>
                {source.referenceId} {source.url}
                <blockquote>{source.quote}</blockquote>
              </li>
            ))}
          </ol>
        </section>
      )}
      {(pending || item.unverifiedCitations.length > 0) && (
        <section aria-label="未確認の参照">
          <h4>未確認の参照（取得記録と一致しないため出典に含めていません）</h4>
          <ul>
            {item.unverifiedCitations.map((citation, i) => (
              <li key={i}>
                {[...new Set([citation.text, citation.referenceId, citation.url])]
                  .filter(Boolean)
                  .join(' ')}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
const NO_APPROVALS: ApprovalSummary[] = [];
const NO_COMMANDS: ReturnType<typeof useAppStore.getState>['commandsByTask'][string] = [];
const NO_AUTO_DECISIONS: AutoPermissionDecision[] = [];
const NO_IMAGES: ReturnType<typeof useAppStore.getState>['imagesByTask'][string] = [];
const NO_FILE_CHANGES: ReturnType<typeof useAppStore.getState>['fileChangesByTask'][string] = [];
const NO_ACTIVITIES: TeamActivitySummary[] = [];
const NO_INTERRUPTED_TURNS: readonly string[] = [];

function CliFailureDiagnostic({
  taskId,
  turnId,
  hasHistoryReason,
}: {
  taskId: string;
  turnId: string;
  hasHistoryReason: boolean;
}) {
  const [result, setResult] = useState<{ text: string; detail?: string | undefined } | null>(null);
  const request = useRef(0);
  const getDiagnostic = window.sprintCoder?.runtime?.getFailureDiagnostic;
  useEffect(() => {
    return () => {
      request.current = 0;
    };
  }, []);

  return (
    <details
      className="turn-failure-diagnostic"
      onToggle={async (event) => {
        const current = ++request.current;
        setResult(null);
        if (!event.currentTarget.open || !getDiagnostic) return;
        try {
          const diagnostic = await getDiagnostic({ taskId, turnId });
          if (current !== request.current) return;
          if (diagnostic === null) {
            setResult({
              text: 'この実行には保存された失敗診断がありません。',
              detail: hasHistoryReason
                ? undefined
                : '停止した工程と原因は不明です。再試行する前に、直前の操作結果と変更が残っていないかを確認してください。',
            });
            return;
          }
          const data = JSON.parse(diagnostic) as {
            providerCode?: string;
            reasonCode?: string;
            source?: string;
          };
          setResult({
            text: diagnostic,
            detail:
              data?.source === 'main' && data.reasonCode === 'runtime_failed_unknown'
                ? '失敗の記録はありますが、停止した工程と原因は不明です。直前の操作結果を確認し、未完了の作業だけを再開してください。'
                : externalCliFailureDetail(data?.providerCode ?? null),
          });
        } catch {
          if (current === request.current)
            setResult({ text: '失敗診断を取得できませんでした。閉じて開くと再試行できます。' });
        }
      }}
    >
      <summary>この実行の失敗診断を表示</summary>
      {result?.detail && <p>{result.detail}</p>}
      <pre>
        {getDiagnostic
          ? (result?.text ?? '診断を読み込んでいます。')
          : 'この環境では失敗診断を取得できません。'}
      </pre>
    </details>
  );
}

export function Timeline({
  taskId,
  variant = 'main',
}: {
  taskId: string;
  variant?: 'main' | 'node';
}) {
  const messages = useAppStore((s) => s.messagesByTask[taskId]) ?? NO_MESSAGES;
  const parent = useAppStore((s) =>
    s.selectedTaskId === taskId ? s.tasks.find((t) => t.id === taskId) : undefined,
  );
  const sending = useAppStore((s) => s.sendingByTask[taskId]);
  const [supplementView, setSupplementView] = useState<{
    parent: typeof parent;
    rows: ModelSupplementRows;
  }>();
  useEffect(() => {
    let current = true;
    if (parent && !parent.archived && window.sprintCoder?.modelSupplement)
      void window.sprintCoder.modelSupplement
        .history(taskId)
        .then((rows) => {
          if (current) setSupplementView({ parent, rows });
        })
        .catch(() => {
          if (current) setSupplementView(undefined);
        });
    return () => {
      current = false;
    };
  }, [taskId, parent, sending]);
  const supplements =
    parent &&
    !parent.archived &&
    supplementView?.parent?.id === parent.id &&
    supplementView.parent.projectId === parent.projectId
      ? supplementView.rows
      : NO_SUPPLEMENTS;
  const webSearch = useAppStore((s) => s.webSearchByTask[taskId]);
  const [searchView, setSearchView] = useState<{
    parent: typeof parent;
    rows: WebSearchHistoryRows;
    failed?: boolean;
  }>();
  useEffect(() => {
    let current = true;
    if (parent && !parent.archived && window.sprintCoder?.webSearch?.history)
      void window.sprintCoder.webSearch
        .history(taskId)
        .then((rows) => {
          if (current) setSearchView({ parent, rows });
        })
        .catch(() => {
          if (current) setSearchView({ parent, rows: NO_SEARCHES, failed: true });
        });
    return () => {
      current = false;
    };
  }, [taskId, parent, sending, webSearch]);
  const searchHistory =
    parent &&
    !parent.archived &&
    searchView?.parent?.id === parent.id &&
    searchView.parent.projectId === parent.projectId
      ? searchView
      : undefined;
  const searches = searchHistory?.rows ?? NO_SEARCHES;
  const hasWorkspace = useAppStore((state) => taskHasEffectiveWorkspaceRoot(taskId, state));
  const hasProject = useAppStore(
    (s) => s.tasks.find((task) => task.id === taskId)?.projectId != null,
  );
  const commandsAvailable = useAppStore((state) => state.commandSandbox?.available === true);
  const turn = useAppStore((s) => s.turnByTask[taskId]);
  const setDraft = useAppStore((s) => s.setDraft);
  // An unread draft can look blank in the composer even when there is saved text.
  const hasEmptyDraft = (state: ReturnType<typeof useAppStore.getState>) =>
    state.draftByTask[taskId] === '';
  const draftIsEmpty = useAppStore(hasEmptyDraft);
  const selected = useAppStore((s) => s.selectedTaskId === taskId);
  const terminals = useAppStore((s) => s.terminalTurnsByTask[taskId]);
  function isDraftCurrent(message: ChatMessage): boolean {
    const current = useAppStore.getState();
    const id = message.turnId;
    const latest = current.turnByTask[taskId];
    if (
      !id ||
      variant !== 'main' ||
      current.selectedTaskId !== taskId ||
      !hasEmptyDraft(current) ||
      current.terminalTurnsByTask[taskId] !== terminals ||
      terminals?.get(id) !== message ||
      current.messagesByTask[taskId] !== messages ||
      current.displayOrdersByTask[taskId] !== orders ||
      (current.commandsByTask[taskId] ?? NO_COMMANDS) !== commands ||
      current.awaitingTurnIdsByTask[taskId]?.has(id) ||
      message.taskId !== taskId ||
      (latest?.turnId === id && latest.status !== 'completed') ||
      current.interruptedTurnIdsByTask[taskId]?.includes(id) ||
      current.canceledTurnIdsByTask[taskId]?.includes(id) ||
      current.turnFailuresByTask[taskId]?.[id] ||
      current.messagesByTask[taskId]
        ?.filter((m) => m.author === 'assistant' && m.turnId === id)
        .at(-1) !== message
    )
      return false;
    return true;
  }
  const cancelActiveTurn = useAppStore((s) => s.cancelActiveTurn);
  const approvals = useAppStore((s) => s.approvalsByTask[taskId]) ?? NO_APPROVALS;
  const commands = useAppStore((s) => s.commandsByTask[taskId]) ?? NO_COMMANDS;
  const approvalHistory = useAppStore((s) => s.approvalHistoryByTask[taskId]) ?? NO_APPROVALS;
  const autoDecisions = useAppStore((s) => s.autoDecisionsByTask[taskId]) ?? NO_AUTO_DECISIONS;
  const activatedSkills = useAppStore((s) => s.activatedSkillsByTask[taskId]);
  const skillsByTurn = useMemo(
    () => groupActivatedSkillsByTurn(activatedSkills ?? []),
    [activatedSkills],
  );
  const autoDecisionTallies = useAppStore((s) => s.autoDecisionCountsByTask[taskId]?.byTurn);
  const turnDiff = useAppStore((s) => s.turnDiffByTask[taskId]);
  const interruptedTurnIds =
    useAppStore((s) => s.interruptedTurnIdsByTask[taskId]) ?? NO_INTERRUPTED_TURNS;
  const canceledTurnIds =
    useAppStore((s) => s.canceledTurnIdsByTask[taskId]) ?? NO_INTERRUPTED_TURNS;
  const turnFailures = useAppStore((s) => s.turnFailuresByTask[taskId]);
  const turnOutcomes = useAppStore((s) => s.turnOutcomesByTask[taskId]);
  const images = useAppStore((s) => s.imagesByTask[taskId]) ?? NO_IMAGES;
  const shownImages = useAppStore((s) => s.shownImagesByTask[taskId]);
  const shownByTurn = useMemo(() => {
    const grouped = new Map<string, ShownImage[]>();
    for (const image of shownImages ?? []) {
      if (image.taskId !== taskId) continue;
      const group = grouped.get(image.turnId) ?? [];
      group.push(image);
      grouped.set(image.turnId, group);
    }
    return grouped;
  }, [taskId, shownImages]);
  const fileChanges = useAppStore((s) => s.fileChangesByTask[taskId]) ?? NO_FILE_CHANGES;
  const graphVersions = useAppStore((s) => s.graphVersionsByTask[taskId]);
  const liveFileEdits = useLiveFileEdits();
  const toolsDisabledTurnIds = useAppStore((s) => s.toolsDisabledTurnIdsByTask[taskId]);
  const resolving = useAppStore((s) => s.resolvingApprovalIds);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Persisted Team history (Core C2b), slotted into the gaps between messages by `recordedAt` so
  // "誰を雇い、誰に任せたか" reads in the same column as the conversation. Message order and every
  // per-message card association below stay exactly as they were; a task with no Team activity
  // gets the shared empty grouping and renders the timeline it rendered before.
  // Only the parts the Timeline shows are selected (issue #863): a Team update that changes a
  // Worker's live output or a message no longer re-renders the whole Timeline.
  const activities = useAppStore((s) => s.teamByTask[taskId]?.activities) ?? NO_ACTIVITIES;
  const workerBreakdownCells = useAppStore(
    useShallow((s) => workerBreakdownCellsFor(s.teamByTask[taskId])),
  );
  const workerBreakdownAll = useMemo(() => {
    const rows: { role: string; status: string }[] = [];
    for (let index = 0; index + 1 < workerBreakdownCells.length; index += 2)
      rows.push({ role: workerBreakdownCells[index]!, status: workerBreakdownCells[index + 1]! });
    return rows;
  }, [workerBreakdownCells]);
  // One group per Turn, built once per change instead of filtering every decision for every
  // message. Each group's counts come from the per-Turn tally, which keeps counting decisions
  // whose rows left the in-memory window.
  const autoDecisionsByTurn = useMemo(() => {
    const byTurn = new Map<string, AutoPermissionDecision[]>();
    for (const decision of autoDecisions) {
      const group = byTurn.get(decision.turnId);
      if (group === undefined) byTurn.set(decision.turnId, [decision]);
      else group.push(decision);
    }
    return byTurn;
  }, [autoDecisions]);
  const activityGroups = useMemo(
    () => groupActivitiesByMessage(messages, activities),
    [messages, activities],
  );
  const assistantCreatedAtByTurn = useMemo(() => {
    const timestamps = new Map<string, number>();
    for (const message of messages) {
      if (message.author !== 'assistant' || message.turnId === null) continue;
      const createdAt = Date.parse(message.createdAt);
      if (Number.isFinite(createdAt)) timestamps.set(message.turnId, createdAt);
    }
    return timestamps;
  }, [messages]);
  const orders = useAppStore((s) => s.displayOrdersByTask[taskId]);

  // One marker per interrupted Turn (issue #842): under its last reply, or under its last request
  // when nothing was written yet. A steered Turn holds several requests with the same Turn id.
  const interruptedMarkerByMessage = useMemo(() => {
    const markers = new Map<string, 'reply' | 'request'>();
    const interrupted = new Set(interruptedTurnIds);
    for (const [id, outcome] of turnOutcomes ?? [])
      if (outcome === 'interrupted') interrupted.add(id);
    if (interrupted.size === 0) return markers;
    const lastReply = new Map<string, string>();
    const lastRequest = new Map<string, string>();
    for (const message of messages) {
      if (message.turnId === null || !interrupted.has(message.turnId)) continue;
      if (message.author === 'assistant') lastReply.set(message.turnId, message.id);
      else if (message.author === 'user') lastRequest.set(message.turnId, message.id);
    }
    for (const [turnId, messageId] of lastRequest)
      if (!lastReply.has(turnId)) markers.set(messageId, 'request');
    for (const messageId of lastReply.values()) markers.set(messageId, 'reply');
    return markers;
  }, [interruptedTurnIds, messages, turnOutcomes]);

  const historyEndMarkers = useMemo(() => {
    const failure = new Map<string, TurnFailureReason | null>();
    const stopped = new Set<string>();
    const anchors = new Map<string, ChatMessage>();
    for (const message of messages) {
      const id = message.turnId;
      if (id === null || (message.author !== 'assistant' && message.author !== 'user')) continue;
      if (message.author === 'assistant' || anchors.get(id)?.author !== 'assistant')
        anchors.set(id, message);
    }
    for (const [id, message] of anchors) {
      const reason = turnFailures && Object.hasOwn(turnFailures, id) ? turnFailures[id] : undefined;
      const outcome = turnOutcomes?.get(id);
      if (outcome === 'canceled') stopped.add(message.id);
      else if (outcome === 'failed' || (outcome === undefined && reason !== undefined))
        failure.set(message.id, reason ?? null);
    }
    return { failure, stopped };
  }, [messages, turnFailures, turnOutcomes]);

  // The cards a Turn left unanswered (issue #1285), under the Turn's last reply — or its last
  // request when nothing was written — so they read after what the Turn said, not above it. A
  // stopped Turn's cards are left unmarked: the stop already says why they went.
  const liveTurnId = turn?.turnId;
  const liveStatus = turn?.status;
  // The row and its Run Card must use the same read, including when one request would fail.
  // Refresh for restored history, a new acceptance, and a settled turn, not for streamed text.
  const persistentAcceptedTurnId = useAppStore((s) => s.persistentTurnByTask[taskId]);
  const settledTurnId =
    liveStatus === 'completed' ||
    liveStatus === 'canceled' ||
    liveStatus === 'failed' ||
    liveStatus === 'interrupted'
      ? liveTurnId
      : undefined;
  const settledStatus = settledTurnId === undefined ? undefined : liveStatus;
  const persistentRefresh = useMemo(
    () => ({ selected, terminals, persistentAcceptedTurnId, settledTurnId, settledStatus }),
    [selected, terminals, persistentAcceptedTurnId, settledTurnId, settledStatus],
  );
  const { entries: persistentHistory, pending: historyPending } = usePersistentHistoryRead(
    taskId,
    persistentRefresh,
    messages.length > 0,
  );
  const lastEvidenceSeq = useAppStore((s) => s.lastSeqByTask[taskId] ?? 0);
  const { markers: persistentOutcomeByMessage, trusted } = useMemo(() => {
    const markers = new Map<string, PersistentEndOutcome>();
    const trusted = trustedPersistentOutcomes(
      persistentHistory,
      taskId,
      lastEvidenceSeq,
      turnOutcomes,
      turnFailures,
    );
    if (trusted.size === 0) return { markers, trusted };
    const anchor = new Map<string, ChatMessage>();
    for (const message of messages) {
      if (
        message.turnId === null ||
        !trusted.has(message.turnId) ||
        (message.author !== 'user' && message.author !== 'assistant')
      )
        continue;
      if (message.author === 'assistant' || anchor.get(message.turnId)?.author !== 'assistant')
        anchor.set(message.turnId, message);
    }
    for (const [id, message] of anchor) markers.set(message.id, trusted.get(id)!);
    return { markers, trusted };
  }, [persistentHistory, lastEvidenceSeq, messages, taskId, turnFailures, turnOutcomes]);
  const canceledApprovalsByMessage = useMemo(() => {
    const byMessage = new Map<string, ApprovalSummary[]>();
    const stopped = new Set(canceledTurnIds);
    if (liveTurnId !== undefined && (liveStatus === 'canceling' || liveStatus === 'canceled'))
      stopped.add(liveTurnId);
    const withdrawn = approvalHistory.filter(
      (approval) => approval.state === 'canceled' && !stopped.has(approval.turnId),
    );
    if (withdrawn.length === 0) return byMessage;
    const lastReply = new Map<string, string>();
    const lastRequest = new Map<string, string>();
    for (const message of messages) {
      if (message.turnId === null) continue;
      if (message.author === 'assistant') lastReply.set(message.turnId, message.id);
      else if (message.author === 'user') lastRequest.set(message.turnId, message.id);
    }
    for (const approval of withdrawn) {
      const messageId = lastReply.get(approval.turnId) ?? lastRequest.get(approval.turnId);
      if (messageId === undefined) continue;
      byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), approval]);
    }
    return byMessage;
  }, [approvalHistory, canceledTurnIds, messages, liveTurnId, liveStatus]);

  const runtimeSummaryByTurn = useMemo(() => {
    const recordsByTurn = new Map<string, { changes: (typeof fileChanges)[number]['changes'] }[]>();
    for (const record of fileChanges) {
      const records = recordsByTurn.get(record.turnId) ?? [];
      records.push({ changes: record.changes });
      recordsByTurn.set(record.turnId, records);
    }
    const summaries = new Map<string, WorkspaceChangeSummary>();
    for (const [turnId, records] of recordsByTurn) {
      const summary = summarizeRuntimeChanges(turnId, records, liveFileEdits);
      if (summary !== null) summaries.set(turnId, summary);
    }
    return summaries;
  }, [fileChanges, liveFileEdits]);

  const latestAssistant = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.author === 'assistant') return message;
    }
    return null;
  }, [messages]);

  const latestAssistantMessageId = latestAssistant?.id ?? null;
  // Reselecting a streaming task can load the partial row with its final ID.
  const latestConfirmed =
    latestAssistant?.turnId != null &&
    terminals?.get(latestAssistant.turnId)?.id === latestAssistant.id;
  const modelComparisons = useTurnModelComparisons(
    taskId,
    latestAssistantMessageId,
    latestConfirmed,
  );
  const isActive = turn ? turn.status === 'running' || turn.status === 'canceling' : false;

  // Autoscroll follows the live tail only while the reader is actually parked at the bottom
  // (issue #3). The state is tagged with the task it was measured on so switching tasks derives
  // back to "following" without an effect having to reset it, and `setFollowState` returns the
  // previous object unchanged on a no-op so the scroll events fired by streaming autoscroll cost
  // no React render.
  const [followState, setFollowState] = useState({ taskId, following: true });
  const following = followState.taskId === taskId ? followState.following : true;

  // Following the tail reads scrollHeight, which forces a layout of the whole Timeline. Several
  // store updates can land in one frame (issue #863), so they share one scroll on the next frame.
  // The scroll handler asks the follower synchronously whether the reader left the tail, so a
  // scroll already scheduled for this frame does not pull a reader who scrolled up back down.
  // Streaming text glides down rather than jumping a chunk at a time, unless the reader asked the
  // system for less motion.
  const [tailFollower] = useState(() =>
    createTailFollower(
      undefined,
      // jsdom and some embedded hosts have no matchMedia; treat that as "motion allowed".
      () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches !== true,
    ),
  );
  useEffect(() => () => tailFollower.cancel(), [tailFollower]);

  const handleScroll = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    const next = tailFollower.observeScroll(node, isPinnedToBottom(node));
    setFollowState((prev) =>
      prev.taskId === taskId && prev.following === next ? prev : { taskId, following: next },
    );
  }, [taskId, tailFollower]);

  // Opening an Auto decision group grows the content above the tail without a scroll event, so
  // the follower and the jump button have to be told the reader is reading (issue #863).
  const leaveTail = useCallback(() => {
    tailFollower.stopFollowing();
    setFollowState((prev) =>
      prev.taskId === taskId && !prev.following ? prev : { taskId, following: false },
    );
  }, [taskId, tailFollower]);

  const jumpToLatest = useCallback(() => {
    tailFollower.scrollNow(scrollRef.current);
    setFollowState({ taskId, following: true });
  }, [taskId, tailFollower]);

  // Switching tasks starts the reader at the newest message. Timeline is not keyed by taskId, so
  // the DOM scroll position carries over from the task we just left.
  useEffect(() => {
    tailFollower.scrollNow(scrollRef.current);
  }, [taskId, tailFollower]);

  useEffect(() => {
    if (following) tailFollower.schedule(scrollRef.current);
  }, [
    tailFollower,
    following,
    messages,
    supplements,
    searches,
    approvals,
    approvalHistory,
    autoDecisions,
    activatedSkills,
    commands,
    turnDiff,
    turn?.stage,
    turn?.streamingContent,
    turn?.status,
    activityGroups,
  ]);

  // A Task whose transcript carries no graph anchor (a graph from before anchors existed, or one
  // whose anchor could not be appended) still needs a way to its saved graph: one card for the
  // latest saved version, at the end of the transcript where the anchor would otherwise sit.
  const savedGraph = useMemo(() => {
    const latest = graphVersions?.[0];
    if (latest === undefined) return null;
    // While a reply is still streaming, its anchor lives in the live bubble rather than in
    // `messages` and may arrive at any moment; the fallback waits for the Turn to settle.
    if (isActive && turn?.streamingMessageId) return null;
    // Only an anchor that will actually render as a card counts: assistant-authored, well-formed,
    // and naming a saved version. A fence typed into a user message (rendered as plain text) or a
    // forged one in a reply must not take this entry point away.
    const anchored = messages.some(
      (message) =>
        message.author === 'assistant' &&
        (hasKnownGraphAnchor(message.content, graphVersions) ||
          (typeof message.workContent === 'string' &&
            hasKnownGraphAnchor(message.workContent, graphVersions))),
    );
    return anchored ? null : latest;
  }, [graphVersions, isActive, messages, turn?.streamingMessageId]);

  const awaiting = useAppStore((s) => s.awaitingTurnIdsByTask[taskId]);
  const ordered = useMemo(
    () =>
      timelineOrder(
        taskId,
        messages,
        commands,
        orders,
        isActive ? turn : undefined,
        awaiting,
        terminals,
      ),
    [taskId, messages, commands, orders, isActive, turn, awaiting, terminals],
  );
  const isEmpty =
    !searchHistory?.failed &&
    !searches.length &&
    !supplements.length &&
    messages.length === 0 &&
    !turn &&
    activityGroups.leading.length === 0;
  function draftAction(message: ChatMessage) {
    const id = message.turnId;
    const order = id ? orders?.get(id) : undefined;
    if (
      !id ||
      message.author !== 'assistant' ||
      message.taskId !== taskId ||
      !selected ||
      !draftIsEmpty ||
      variant !== 'main' ||
      awaiting?.has(id) ||
      terminals?.get(id) !== message ||
      ordered.replies.get(id) !== message ||
      (order?.conclusion && ('kind' in order.conclusion || order.conclusion.summary)) ||
      (order &&
        (order.conclusion ||
          ordered.cardTurns.has(id) ||
          order.parts.some((part) => part.kind === 'command')) &&
        !ordered.byReply.get(message.id)?.some((item) => item.kind === 'text' && item.seq > 0)) ||
      (turn?.turnId === id && turn.status !== 'completed') ||
      turnFailures?.[id] ||
      canceledTurnIds.includes(id) ||
      interruptedTurnIds.includes(id)
    )
      return;
    return {
      isDraftCurrent: () => isDraftCurrent(message),
      onUseIssueDraft: (text: string) => setDraft(taskId, text),
    };
  }
  // A desktop-control command shows what its approval card described. Both carry the Turn and the
  // call's id; a call id alone can repeat in another Turn of the Task.
  const desktopActionByCall = useMemo(
    () => desktopActionsByCall([...approvalHistory, ...approvals]),
    [approvalHistory, approvals],
  );

  function renderCard(card: (typeof commands)[number]) {
    return (
      <CommandCard
        key={JSON.stringify([taskId, card.command.turnId, card.command.id])}
        taskId={taskId}
        card={card}
        desktopAction={desktopActionByCall.get(
          desktopCallKey(card.command.turnId, card.command.callId),
        )}
      />
    );
  }

  function renderItems(
    items: typeof ordered.live,
    streaming: boolean,
    replyImages: ShownImage[] | undefined,
    message?: ChatMessage,
  ) {
    if (!items.length) return null;
    let source = '';
    const cards = [];
    for (const item of items) {
      if (item.kind === 'text') source += item.content;
      else if (item.kind === 'command')
        cards.push({ offset: source.length, element: renderCard(item.card) });
    }
    const tail = items.at(-1);
    const action = message && draftAction(message);
    return (
      <OrderedReply
        images={replyImages}
        detachedAnswer={
          tail?.kind === 'summary' || tail?.kind === 'fallback' ? tail.content : undefined
        }
        source={source}
        cards={cards}
        isStreaming={streaming}
        finalSource={
          message?.workContent
            ? message.content
            : message && tail?.kind === 'text'
              ? tail.content
              : ''
        }
        {...action}
      />
    );
  }

  // Keep the transient row in the same React child list as its durable successor.
  type Standalone = { turnId: string; items: typeof ordered.live; streaming: boolean };
  const rows: (ChatMessage | Standalone)[] = [];
  for (const message of messages) {
    rows.push(message);
    const items = ordered.withoutReply.get(message.id);
    if (items && message.turnId) rows.push({ turnId: message.turnId, items, streaming: false });
  }
  if (turn && ordered.live.length)
    rows.push({ turnId: turn.turnId, items: ordered.live, streaming: true });
  // A Turn may include several user messages. Keep one destination even if it ended without text.
  const imageRows = new Map<string, number>();
  if (shownByTurn.size)
    rows.forEach((row, index) => {
      if (!row.turnId || !shownByTurn.has(row.turnId)) return;
      if (
        'items' in row ||
        row.author === 'assistant' ||
        (row.author === 'user' && !imageRows.has(row.turnId))
      )
        imageRows.set(row.turnId, index);
    });

  // Display only: never add these rows to messages, action targets or derived history.
  const before = new Map<number, SeparateRow[]>();
  const detached = new Map<string, SeparateRow[]>();
  for (const item of [...supplements, ...searches].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    if (item.detached) {
      const group = detached.get(item.generation) ?? [];
      group.push(item);
      detached.set(item.generation, group);
    } else {
      const position = rows.findIndex(
        (row) => 'createdAt' in row && row.createdAt > item.createdAt,
      );
      const group = before.get(position) ?? [];
      group.push(item);
      before.set(position, group);
    }
  }
  function renderSeparate(item: SeparateRow) {
    if ('query' in item) return <WebSearchResult key={item.turnId} item={item} />;
    return (
      <section
        key={item.turnId}
        aria-label="選択IDを添えた質問"
        style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
      >
        <p>{item.question}</p>
        <p>{item.answer}</p>
        {item.state === 'completed' ? (
          <ModelIdComparison selected={item.selected} reported={item.reported} />
        ) : (
          <p className="sys-notice">
            {
              {
                pending: '回答中',
                failed: '回答に失敗しました',
                interrupted: '中断しました',
                canceled: 'キャンセルしました',
              }[item.state]
            }
          </p>
        )}
      </section>
    );
  }

  // A settled Turn only has a visible RunCard if one of its requests can host it.
  // Use that same row for suppression, not merely the presence of a current Turn.
  let settledRunCardRow: ChatMessage | undefined;
  if (turn && !isActive && turn.status !== 'completed') {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (
        'author' in row &&
        row.author === 'user' &&
        row.turnId === turn.turnId &&
        !awaiting?.has(row.turnId) &&
        !activityGroups.byMessageId[row.id]?.length
      ) {
        settledRunCardRow = row;
        break;
      }
    }
  }
  const currentFailureInHistory =
    turn?.status === 'failed' &&
    rows.some(
      (row) =>
        'author' in row &&
        row.turnId === turn.turnId &&
        !awaiting?.has(row.turnId) &&
        historyEndMarkers.failure.has(row.id),
    );

  // Put each Turn's saved activations on its one visible reply, or on the
  // last request when the Turn never produced one. Streaming takes precedence.
  const skillRowByTurn = new Map<string, { index: number; priority: number }>();
  if (skillsByTurn.size > 0) {
    rows.forEach((row, index) => {
      if (row.turnId === null || !skillsByTurn.has(row.turnId)) return;
      if ('author' in row && awaiting?.has(row.turnId)) return;
      const priority =
        'items' in row
          ? row.streaming
            ? 4
            : 2
          : row.author === 'assistant'
            ? 3
            : row.author === 'user'
              ? 1
              : 0;
      if (priority > 0 && priority >= (skillRowByTurn.get(row.turnId)?.priority ?? 0)) {
        skillRowByTurn.set(row.turnId, { index, priority });
      }
    });
  }

  return (
    <GraphTaskContext.Provider value={taskId}>
      <TurnAnnouncement
        taskId={selected ? taskId : undefined}
        turn={selected ? turn : undefined}
        commands={commands}
        persistent={
          !!liveTurnId &&
          (persistentAcceptedTurnId === liveTurnId ||
            persistentHistory.some(
              ({ acceptance }) =>
                acceptance.taskId === taskId &&
                acceptance.turnId === liveTurnId &&
                acceptance.seq <= lastEvidenceSeq,
            ))
        }
        pending={historyPending}
        outcome={liveTurnId ? trusted.get(liveTurnId) : undefined}
      />
      <div
        className="timeline-scroll"
        data-testid="timeline-scroll"
        data-task-id={taskId}
        ref={scrollRef}
        onScroll={handleScroll}
      >
        <div className="timeline">
          {searchHistory?.failed && (
            <p role="alert" className="sys-notice">
              Web検索の履歴を読み込めませんでした。
            </p>
          )}
          {isEmpty && (
            <StageStart
              kind={hasWorkspace ? 'workspace' : 'chat'}
              lead={
                hasWorkspace
                  ? '相談のほか、作業フォルダーのファイルを調べたり編集したりできます。作業が始まると、進み具合を進行画面で追えます。操作の確認は権限の設定に従います。'
                  : '文章の下書きや考えの整理など、ファイルを使わない相談ができます。'
              }
              onPick={(text) => {
                setDraft(taskId, text);
                requestAnimationFrame(() =>
                  scrollRef.current
                    ?.closest('.surface')
                    ?.querySelector<HTMLElement>('[data-testid="composer-textarea"]')
                    ?.focus(),
                );
              }}
            >
              {!hasWorkspace && (
                <>
                  <p>
                    {commandsAvailable
                      ? '作業フォルダーを選ぶと、ファイルとコマンドを使えます。'
                      : '作業フォルダーを選ぶと、ファイルを使えます。'}
                  </p>
                  {hasProject && <WorkspaceFolderButton taskId={taskId} />}
                </>
              )}
            </StageStart>
          )}

          {activityGroups.leading.map((activity) => (
            <TeamActivityCard key={activity.id} activity={activity} />
          ))}

          {rows.map((message, index) => {
            const turnId = message.turnId;
            const replyImages =
              turnId && imageRows.get(turnId) === index ? shownByTurn.get(turnId) : undefined;
            // Keep OrderedReply at the same child index when a live row becomes durable.
            const precedingSupplements = before.get(index)?.map(renderSeparate);
            const skillNotice =
              turnId !== null && skillRowByTurn.get(turnId)?.index === index ? (
                <p
                  className="sys-notice turn-skill-activations"
                  role="note"
                  data-testid="turn-skill-activations"
                >
                  自動で読み込んだSkill：
                  {skillsByTurn
                    .get(turnId)
                    ?.map(({ label }) => label)
                    .join('、')}
                </p>
              ) : null;
            if ('items' in message)
              return (
                <div key={JSON.stringify([taskId, message.turnId])} style={{ display: 'contents' }}>
                  {precedingSupplements}
                  {renderItems(message.items, message.streaming, replyImages)}
                  {skillNotice}
                </div>
              );
            if (message.turnId && awaiting?.has(message.turnId)) return null;
            const messageActivities = activityGroups.byMessageId[message.id] ?? [];
            const showRunCardAfter =
              turn &&
              (isActive || turn.status === 'completed'
                ? message.author === 'user' &&
                  message.turnId === turn.turnId &&
                  (isActive || messageActivities.length === 0)
                : settledRunCardRow === message);
            const commandCards = ordered.afterRequest.get(message.id) ?? [];
            const projected = ordered.byReply.get(message.id);
            const approvalRows =
              message.author === 'user' && message.turnId !== null
                ? approvalHistory.filter(
                    (approval) =>
                      approval.turnId === message.turnId && approval.state === 'resolved',
                  )
                : [];
            const canceledApprovalRows = canceledApprovalsByMessage.get(message.id) ?? [];
            const autoDecisionRows =
              message.author === 'user' && message.turnId !== null
                ? (autoDecisionsByTurn.get(message.turnId) ?? NO_AUTO_DECISIONS)
                : NO_AUTO_DECISIONS;
            const turnImages =
              message.author === 'user' && message.turnId !== null
                ? images.filter((image) => image.turnId === message.turnId)
                : [];
            // One card per tool call rather than one merged list per Turn (issue #37): the order and
            // grouping are what the Runtime actually did, and collapsing them would turn "edited A,
            // ran the test, then edited B" into a flat set that reads as a single batch.
            const turnFileChanges =
              message.author === 'user' && message.turnId !== null
                ? fileChanges.filter((entry) => entry.turnId === message.turnId)
                : [];
            const runtimeSummary =
              message.author === 'assistant' && message.turnId !== null
                ? runtimeSummaryByTurn.get(message.turnId)
                : undefined;
            const persistedDiff =
              message.author === 'assistant' &&
              message.turnId !== null &&
              turnDiff?.turnId === message.turnId
                ? turnDiff
                : undefined;
            const workspaceDiff = mergeWorkspaceDiffs(persistedDiff, runtimeSummary?.diff);
            const workerBreakdown =
              message.id === latestAssistantMessageId ? workerBreakdownAll : [];
            // A request that produced nothing must not read as success (issue #11). Detected from the
            // stored message, which is exactly why the directive is kept in the message text rather
            // than injected invisibly in the adapter.
            // Only once this message's Turn has actually stopped. The Run Card stays mounted after
            // completion (with a terminal status), so "is `turn` still about this message" is not the
            // question — "is it still working" is.
            const stillRunning =
              turn !== undefined &&
              turn.turnId === message.turnId &&
              (turn.status === 'running' || turn.status === 'canceling');
            const imageRequestUnfulfilled =
              message.author === 'user' &&
              message.turnId !== null &&
              message.content.startsWith(IMAGEGEN_PREFIX) &&
              turnImages.length === 0 &&
              !stillRunning;
            const activityGroupActive =
              message.author === 'user' &&
              message.turnId !== null &&
              isActive &&
              turn?.turnId === message.turnId;
            const activityStartedAtMs =
              turn?.turnId === message.turnId ? turn.startedAt : Date.parse(message.createdAt);
            const activityFinishedAtMs =
              turn?.turnId === message.turnId && turn.finishedAt !== undefined
                ? turn.finishedAt
                : message.turnId === null
                  ? null
                  : (assistantCreatedAtByTurn.get(message.turnId) ?? null);
            const workContent = ordered.workByRequest.get(message.id) ?? null;
            // A Turn a restart cut short stays marked in the history (issue #842): the restart notice
            // can be dismissed, and a partial reply would otherwise read as a finished answer. The
            // marker sits under the reply, or under the request when nothing was written yet. The
            // current Turn uses its RunCard only when it actually displays the same outcome.
            const showsCurrentOutcome = settledRunCardRow && turn?.turnId === message.turnId;
            const interruptedMarker =
              showsCurrentOutcome && turn?.status === 'interrupted'
                ? null
                : (interruptedMarkerByMessage.get(message.id) ?? null);
            const outcome = persistentOutcomeByMessage.get(message.id);
            const failure = historyEndMarkers.failure.get(message.id);
            const persistentStop = outcome === 'stop_confirmed' || outcome === 'stop_unconfirmed';
            const showPersistentStop =
              persistentStop && !(showsCurrentOutcome && turn?.status === 'canceled');
            const stopped =
              !persistentStop &&
              !(showsCurrentOutcome && turn?.status === 'canceled') &&
              historyEndMarkers.stopped.has(message.id);
            const ids =
              message.author === 'assistant' ? modelComparisons.get(message.id) : undefined;
            return (
              <div
                key={projected?.length ? JSON.stringify([taskId, message.turnId]) : message.id}
                style={{ display: 'contents' }}
              >
                {precedingSupplements}
                {projected ? (
                  renderItems(projected, stillRunning, replyImages, message)
                ) : (
                  <MessageBubble
                    taskId={taskId}
                    images={replyImages}
                    author={message.author}
                    content={message.content}
                    attachments={message.attachments}
                    requireDraftAction
                    {...draftAction(message)}
                  />
                )}
                {ids !== undefined && ids.turnId === message.turnId && (
                  <ModelIdComparison selected={ids.selected} reported={ids.reported} />
                )}
                {skillNotice}
                {message.author === 'user' &&
                  message.turnId !== null &&
                  toolsDisabledTurnIds?.includes(message.turnId) && (
                    <p className="sys-notice" role="status">
                      接続先がツール付きの送信を受け付けなかったため、ツールなしで再送しました。
                    </p>
                  )}
                {showPersistentStop && (
                  <p className="sys-notice" role="note" data-testid="persistent-stop-history">
                    {outcome === 'stop_confirmed'
                      ? '持続モード · 停止確認済'
                      : '持続モード · 停止未確認'}
                  </p>
                )}
                {failure !== undefined && (
                  <div
                    className="turn-failure-marker"
                    role="note"
                    data-testid="turn-failure-marker"
                  >
                    <strong>
                      {outcome === 'deadline_reached' ? PERSISTENT_DEADLINE_TEXT : '失敗'}
                    </strong>
                    {outcome !== 'deadline_reached' && (
                      <span>
                        {failure === null
                          ? TURN_FAILURE_UNRECORDED_TEXT
                          : TURN_FAILURE_TEXT[failure]}
                      </span>
                    )}
                    {(failure === null ||
                      failure === 'cli_failed' ||
                      failure === 'cli_stop_unconfirmed' ||
                      mainTurnFailureReasonSchema.safeParse(failure).success) &&
                      message.turnId !== null && (
                        <CliFailureDiagnostic
                          key={JSON.stringify([taskId, message.turnId])}
                          taskId={taskId}
                          turnId={message.turnId}
                          hasHistoryReason={failure !== null || outcome === 'deadline_reached'}
                        />
                      )}
                    {failure === 'api_credentials' && (
                      <button
                        type="button"
                        className="cmp-chip"
                        onClick={requestOpenProviderSettings}
                      >
                        接続設定を開く
                      </button>
                    )}
                  </div>
                )}
                {stopped && (
                  <p
                    className="turn-interrupted-marker"
                    role="note"
                    data-testid="turn-stopped-marker"
                  >
                    <strong>停止</strong>
                    {message.author === 'assistant'
                      ? 'この回答は完了する前に停止されました。'
                      : '回答の前に停止しました。'}
                  </p>
                )}
                {interruptedMarker !== null && (
                  <p
                    className="turn-interrupted-marker"
                    role="note"
                    data-testid="turn-interrupted-marker"
                  >
                    <strong>中断</strong>
                    {interruptedMarker === 'reply'
                      ? 'アプリの再起動で、このTurnは途中で止まりました。この回答は完了していません。'
                      : 'アプリの再起動で、このTurnは回答の前に止まりました。'}
                  </p>
                )}
                {showRunCardAfter && (
                  <RunCard
                    turn={turn}
                    taskId={taskId}
                    variant={variant}
                    onStop={() => void cancelActiveTurn(taskId)}
                    failureShownInHistory={currentFailureInHistory}
                    persistentHistory={persistentHistory}
                  />
                )}
                {approvalRows.map((approval) => (
                  <ApprovalAuditRow key={approval.id} approval={approval} />
                ))}
                <AutoDecisionAuditGroup
                  decisions={autoDecisionRows}
                  onExpand={leaveTail}
                  tally={
                    message.author === 'user' && message.turnId !== null
                      ? (autoDecisionTallies?.[message.turnId] ?? null)
                      : null
                  }
                />
                {commandCards.map(renderCard)}
                {canceledApprovalRows.map((approval) => (
                  <ApprovalCanceledRow key={approval.id} approval={approval} />
                ))}
                {turnFileChanges.map((entry) => (
                  <FileChangeCard key={entry.seq} changes={entry.changes} />
                ))}
                {turnImages.map((image) => (
                  <GeneratedImageCard key={image.id} image={image} />
                ))}
                {message.author === 'user' &&
                  replyImages?.map((image) => <ShownImageCard key={image.id} image={image} />)}
                {imageRequestUnfulfilled && <MissingGeneratedImageNotice />}
                {workspaceDiff !== null && (
                  <TurnDiffCard
                    diff={workspaceDiff}
                    lineStats={runtimeSummary?.lineStats ?? null}
                    workerBreakdown={workerBreakdown}
                    elapsedMs={
                      turn?.turnId === workspaceDiff.turnId && turn.finishedAt !== undefined
                        ? turn.finishedAt - turn.startedAt
                        : null
                    }
                  />
                )}
                {(messageActivities.length > 0 || workContent !== null) && (
                  <TeamActivityGroup
                    activities={messageActivities}
                    active={activityGroupActive}
                    startedAtMs={activityStartedAtMs}
                    finishedAtMs={activityFinishedAtMs}
                    workContent={workContent}
                  />
                )}
              </div>
            );
          })}
          {before.get(-1)?.map(renderSeparate)}
          {[...detached].map(([id, items]) => (
            <details key={id}>
              <summary>以前の履歴（読み取り専用）</summary>
              {items.map(renderSeparate)}
            </details>
          ))}

          {savedGraph !== null && (
            <InlineGraphCard
              reference={{
                graphId: savedGraph.id,
                revision: savedGraph.revision,
                renderRevision: savedGraph.renderRevision,
                title: savedGraph.title,
                kind: savedGraph.kind,
              }}
              caption="保存済みの図"
            />
          )}

          {approvals.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              busy={resolving[approval.id] === true}
              onDecision={(decision, userInputSelection, grantScope) =>
                resolveApproval(taskId, approval.id, decision, userInputSelection, grantScope)
              }
            />
          ))}
        </div>
      </div>
      {/* Keep this space reserved so toggling the button does not resize the scrollport. */}
      <div className="timeline-jump">
        {!following && (
          <button
            type="button"
            className="timeline-jump-button"
            data-testid="timeline-jump-latest"
            onClick={jumpToLatest}
          >
            <ArrowDown aria-hidden="true" size={14} /> 最新へ
          </button>
        )}
      </div>
    </GraphTaskContext.Provider>
  );
}

/** The desktop-control descriptions of approvals, by Turn and call id (`desktopCallKey`). */
export function desktopActionsByCall(
  approvals: readonly ApprovalSummary[],
): ReadonlyMap<string, NonNullable<ApprovalSummary['desktopAction']>> {
  const byCall = new Map<string, NonNullable<ApprovalSummary['desktopAction']>>();
  for (const approval of approvals)
    if (approval.desktopAction !== undefined)
      byCall.set(desktopCallKey(approval.turnId, approval.callId), approval.desktopAction);
  return byCall;
}

export function desktopCallKey(turnId: string, callId: string): string {
  return JSON.stringify([turnId, callId]);
}

export function mergeWorkspaceDiffs(
  persisted: TurnDiff | undefined,
  runtime: TurnDiff | undefined,
): TurnDiff | null {
  if (persisted === undefined) return runtime ?? null;
  if (runtime === undefined) return persisted.entries.length === 0 ? null : persisted;
  const runtimeEntries = [...runtime.entries];
  const entries = [...runtimeEntries];
  for (const entry of persisted.entries) {
    const rootedMatches = runtimeEntries.filter((candidate) =>
      sameRootedWorkspaceEntry(entry, candidate),
    );
    // Main now projects both durable Saga diffs and Runtime reports through the same sealed root
    // identity. Legacy absolute paths have no trustworthy root binding and therefore stay visible.
    const reverseMatches =
      rootedMatches.length === 1
        ? persisted.entries.filter((candidate) =>
            sameRootedWorkspaceEntry(candidate, rootedMatches[0]!),
          )
        : [];
    if (rootedMatches.length === 1 && reverseMatches.length === 1) {
      // Only Main knows that the file was changed after the edit, so its row is the one shown.
      if (entry.status === 'external_drift')
        entries[runtimeEntries.indexOf(rootedMatches[0]!)] = entry;
      continue;
    }
    entries.push(entry);
  }
  return {
    turnId: runtime.turnId,
    entries: entries.map((entry, index) => ({ ...entry, ordinal: index + 1 })),
  };
}

function sameRootedWorkspaceEntry(persisted: TurnDiffEntry, runtime: TurnDiffEntry): boolean {
  return (
    persisted.kind === runtime.kind &&
    persisted.path === runtime.path &&
    persisted.destination === runtime.destination
  );
}

const NO_BREAKDOWN_CELLS: readonly string[] = [];
const breakdownCellsByTeam = new WeakMap<TeamDetail, readonly string[]>();

/** The Turn summary's Worker breakdown as flat [role, status, ...] cells, so a shallow compare of
 * the selection skips a re-render when a Team update did not change what the summary shows. */
export function workerBreakdownCellsFor(team: TeamDetail | null | undefined): readonly string[] {
  if (team === null || team === undefined) return NO_BREAKDOWN_CELLS;
  const cached = breakdownCellsByTeam.get(team);
  if (cached !== undefined) return cached;
  // The Leader is named as the live stage names it (`laneNames` in LiveStage).
  const leaderName = team.workers.length === 1 ? '担当' : 'まとめ役';
  const cells = team.workers.flatMap((worker) => [
    worker.kind === 'leader' ? leaderName : worker.role,
    workerBreakdownStatus(worker, team),
  ]);
  breakdownCellsByTeam.set(team, cells);
  return cells;
}

/**
 * A Worker whose step failed and now waits for a resume reads as idle ("待機中") from its own state,
 * so the breakdown says it stopped and why (issue #842), from its latest persisted execution. Only a
 * step still waiting for a resume does: a failed execution is terminal history, and a Worker that has
 * done other work since (or sits idle) keeps the label of its own state.
 */
function workerBreakdownStatus(
  worker: { id: string; state: string },
  team: Pick<TeamDetail, 'executions' | 'missions'> | null | undefined,
): string {
  const execution = latestExecutionForWorker(team?.executions, worker.id);
  const phase = workerWorkPhase(worker, execution);
  if (phase !== null) return WORK_PHASE_LABELS[phase];
  if (execution === null || execution.state !== 'waiting_resume') {
    if (worker.state === 'stopped') return stoppedWorkerLabel(execution);
    return worker.state === 'busy'
      ? workerStatusLabel(worker, execution)
      : worker.state === 'done' && execution?.unverifiedCriteria !== undefined
        ? describeExecution(execution).stateLabel
        : workerStateLabel(worker.state);
  }
  // A graph step resumed by hand stays waiting_resume, with its old failure, until the scheduler
  // admits it; the old reason would read as the step still being stopped.
  const resumePending = (team?.missions ?? []).some((mission) =>
    mission.steps.some(
      (step) => step.executionId === execution.id && step.graph?.stepResumePending === true,
    ),
  );
  if (resumePending) return '再開済み';
  const reason = stoppedExecutionReason(execution);
  const label = executionStateLabel(execution.state);
  return reason === null ? label : `${label}: ${reason}`;
}

/**
 * A Worker is also stopped after its work is over (released, or archived when the Team is formed
 * again), and "停止" alone reads as a failure. So it says how its last recorded work ended. A direct
 * message leaves no execution, so without one only the stop itself can be said.
 */
function stoppedWorkerLabel(execution: TeamExecutionSummary | null): string {
  switch (execution?.state) {
    case 'completed':
      return describeExecution(execution).stateLabel;
    case 'failed':
      return '失敗';
    case 'canceled':
      return '取り消し';
    case undefined:
      return '停止（作業の記録なし）';
    default:
      return '停止';
  }
}

function workerStateLabel(state: string): string {
  switch (state) {
    case 'done':
      return '完了';
    case 'busy':
      return '実行中';
    case 'waiting':
    case 'ready':
      return '待機中';
    case 'invited':
    case 'spawning':
      return '準備中';
    case 'failed':
      return '失敗';
    default:
      return state;
  }
}
