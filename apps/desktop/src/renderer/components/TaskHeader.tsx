import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/appStore';
import { activityLabel } from '../lib/stages';
import {
  goesOnByItself,
  pendingFollowUp,
  stageBeforeFollowUp,
  stageShortfall,
} from '../lib/live-stage-view';
import { useTeamAutoContinue } from './ChatSurface/TeamAutoContinueNotice';
import { useLiveStage } from '../lib/use-live-stage';
import type { LiveStage } from '../lib/live-stage';
import { PanelLeft } from './icons';
import { TeamGraphButton } from './TeamGraphPanel';
import { shortcut, toggleSideChat } from './SideChat/actions';
import { SIDEBAR_SHORTCUT_ARIA, SIDEBAR_SHORTCUT_LABEL } from '../lib/sidebar-preference';
import type { TurnStatus } from '../store/appStore';
import type { TaskSummary } from '../types/sprint-coder';

const statusLabels: Record<TurnStatus | 'idle' | 'waiting', string> = {
  idle: '待機中',
  running: '作業中',
  waiting: '承認待ち',
  completed: '完了',
  canceling: '停止中',
  canceled: '停止済み',
  failed: 'エラー',
  interrupted: '中断',
};

/**
 * How a Task stands that has no Turn in this session, such as one opened again: read from the same
 * records as the live stage, so the two say the same. A Task never asked anything is waiting.
 */
function recordedStatus(stage: LiveStage): { status: keyof typeof statusLabels; label: string } {
  const of = (status: keyof typeof statusLabels, label = statusLabels[status]) => ({
    status,
    label,
  });
  switch (stage.phase) {
    case 'completed':
      return of('completed', stageShortfall(stage) === null ? '完了' : '終了');
    case 'running':
      return of('running');
    // Jobs still in line: the live stage calls this 進行中, so the header does too.
    case 'waiting':
      return of('running', '進行中');
    case 'failed':
      return of('failed');
    case 'stopped':
      return of('canceled');
    case 'paused':
      return of('interrupted', '再開待ち');
    default:
      return of('idle');
  }
}

function revealTaskApproval(taskId: string, index: number): void {
  const timeline = Array.from(
    document.querySelectorAll<HTMLElement>('.timeline-scroll[data-task-id]'),
  ).find((element) => element.dataset.taskId === taskId && element.closest('[inert]') === null);
  // Timeline renders one card per approval in store order.
  const card = timeline?.querySelectorAll<HTMLElement>('[data-testid="approval-card"]')[index];
  if (card == null) return;
  card.scrollIntoView({ block: 'nearest' });
  card.focus({ preventScroll: true });
}

export function TaskHeader({
  task,
  onToggleTeam,
  inert,
  onToggleSidebar,
  sidebarCollapsed = false,
  stageShowing = false,
  onToggleStage,
}: {
  task: TaskSummary;
  /** Enters Team mode via App's morph orchestration (SurfaceLayer/TeamCanvas, Slice 6.2) instead
   * of flipping the store directly — see App.tsx's `requestEnterTeam`. */
  onToggleTeam: () => void;
  inert?: boolean;
  /** Shows/hides the Task history sidebar (issue #12). Lives here rather than inside the sidebar
   * itself because it has to stay reachable while the sidebar is collapsed. */
  onToggleSidebar?: (() => void) | undefined;
  sidebarCollapsed?: boolean;
  /** Whether the live stage (進行画面) covers the conversation now. */
  stageShowing?: boolean;
  /** Opens the live stage, or goes back to the conversation. Absent where the stage cannot show. */
  onToggleStage?: (() => void) | undefined;
}) {
  const renameTask = useAppStore((s) => s.renameTask);
  const teamViewOpen = useAppStore((s) => s.teamViewOpen);
  const sideChatOpen = useAppStore((s) => s.sideChatOpen);
  const teamBusy = useAppStore((s) => s.teamBusy);
  // A Team starts from the conversation and opens its view by itself, so the button is only the
  // way back to a Team this task already has (after its view was closed).
  // A failed Team subscription leaves it unknown whether one exists; the button stays then, since
  // opening the view is also what re-establishes the subscription.
  const hasTeam = useAppStore(
    (s) => s.teamByTask[task.id] != null || s.teamLoadFailedByTask[task.id] === true,
  );
  const turn = useAppStore((s) => s.turnByTask[task.id]);
  // The stage has something to show once the Task has been asked anything.
  const hasWork = useAppStore(
    (s) => s.turnByTask[task.id] !== undefined || (s.messagesByTask[task.id]?.length ?? 0) > 0,
  );
  const approvals = useAppStore((s) => s.approvalsByTask[task.id]) ?? [];
  const stage = useLiveStage(
    task.id,
    true,
    undefined,
    turn === undefined && !task.activeTurnId && hasWork,
  );
  // Work the app holds back, or is about to go on with, is not called 完了: as on the live stage.
  const followUpView = useTeamAutoContinue(task.id).state?.view ?? null;
  const followUp = turn?.status === 'completed' ? pendingFollowUp('completed', followUpView) : null;
  const recorded =
    followUp !== null
      ? goesOnByItself(followUp)
        ? { status: 'running' as const, label: '進行中' }
        : { status: 'interrupted' as const, label: '再開待ち' }
      : stage === null
        ? null
        : recordedStatus(stageBeforeFollowUp(stage, followUpView));
  const activity =
    task.activeTurnId && task.activeTurnId !== turn?.turnId
      ? 'running'
      : followUp !== null
        ? recorded!.status
        : (turn?.status ?? recorded?.status ?? 'idle');
  // A Mission can still request approval after the conversation ends. Only suppress
  // approvals belonging to the stopping or finished conversation turn.
  const visibleApprovals =
    turn && turn.status !== 'running'
      ? approvals.filter((approval) => approval.turnId !== turn.turnId)
      : approvals;
  const approvalCount = visibleApprovals.length;
  const status = approvalCount > 0 ? 'waiting' : activity;
  const progress = useAppStore((s) =>
    !task.activeTurnId || task.activeTurnId === turn?.turnId
      ? activityLabel(turn, s.commandsByTask[task.id])
      : undefined,
  );
  const statusLabel =
    status === 'running' && progress
      ? progress
      : status === recorded?.status
        ? recorded.label
        : statusLabels[status];
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(task.title);
  const [syncedTitle, setSyncedTitle] = useState(task.title);
  const inputRef = useRef<HTMLInputElement>(null);

  // Keep the draft in sync with the persisted title while not editing (render-time adjustment
  // instead of an effect, per react-hooks/set-state-in-effect).
  if (!editing && task.title !== syncedTitle) {
    setSyncedTitle(task.title);
    setDraftTitle(task.title);
  }

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function commit() {
    setEditing(false);
    const trimmed = draftTitle.trim();
    if (trimmed && trimmed !== task.title) {
      void renameTask(task.id, trimmed);
    } else {
      setDraftTitle(task.title);
    }
  }

  function cancel() {
    setEditing(false);
    setDraftTitle(task.title);
  }

  return (
    <header className="task-header" inert={inert}>
      {onToggleSidebar !== undefined && (
        <button
          type="button"
          className="sidebar-toggle"
          data-testid="sidebar-toggle"
          aria-expanded={!sidebarCollapsed}
          aria-label={sidebarCollapsed ? 'タスク履歴を開く' : 'タスク履歴を閉じる'}
          aria-keyshortcuts={SIDEBAR_SHORTCUT_ARIA}
          title={`${sidebarCollapsed ? 'タスク履歴を開く' : 'タスク履歴を閉じる'} (${SIDEBAR_SHORTCUT_LABEL})`}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} />
        </button>
      )}
      {editing ? (
        <input
          ref={inputRef}
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              cancel();
            }
          }}
          aria-label="タスク名を編集"
          maxLength={200}
          className="task-title-input"
        />
      ) : (
        <button
          type="button"
          className="task-title"
          style={{ cursor: 'text' }}
          onClick={() => setEditing(true)}
          title="クリックしてタスク名を変更"
        >
          {task.title || '無題のタスク'}
        </button>
      )}
      <span className="sr-only" role="status">
        {statusLabel}
      </span>
      {status === 'waiting' ? (
        <button
          type="button"
          className="task-header-status task-header-status--waiting"
          data-testid="task-header-approval"
          aria-label={'承認待ち ' + approvalCount + '件。確認箇所へ移動'}
          onClick={() =>
            revealTaskApproval(
              task.id,
              approvals.findIndex((approval) => approval === visibleApprovals[0]),
            )
          }
        >
          <span className="task-header-status-dot" aria-hidden="true" />
          承認待ち <span className="task-header-status-count">{approvalCount}</span>
        </button>
      ) : (
        <span className={'task-header-status task-header-status--' + status} aria-hidden="true">
          <span className="task-header-status-dot" />
          {statusLabel}
        </span>
      )}
      {!task.archived && (
        <button
          type="button"
          className="side-toggle"
          data-testid="side-chat-toggle"
          title={'サイドチャット（' + shortcut + '）'}
          aria-pressed={sideChatOpen}
          onClick={toggleSideChat}
        >
          サイドチャット
        </button>
      )}
      {onToggleStage !== undefined && (hasWork || stageShowing) && (
        <button
          type="button"
          className="stage-btn"
          data-testid="stage-toggle"
          aria-pressed={stageShowing}
          title={stageShowing ? '会話に戻る' : '進行画面を開く'}
          onClick={onToggleStage}
        >
          進行画面
        </button>
      )}
      {hasTeam && (
        <button
          type="button"
          className="team-btn"
          data-testid="team-toggle"
          disabled={teamBusy}
          aria-pressed={teamViewOpen}
          aria-label="Teamを開く"
          title="Teamを開く"
          onClick={onToggleTeam}
        >
          Team
        </button>
      )}
      {hasTeam && !inert && <TeamGraphButton key={task.id} taskId={task.id} />}
    </header>
  );
}
