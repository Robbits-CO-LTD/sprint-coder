import { useCallback, useEffect, useMemo } from 'react';
import type { ComponentProps } from 'react';
import './live-stage.css';
import { LiveStage } from './LiveStage';
import { useAppStore } from '../../store/appStore';
import { buildLiveStage, liveStageInput } from '../../lib/live-stage';
import type { LiveStage as LiveStageState } from '../../lib/live-stage';
import {
  useReducedStageMotion,
  dismissStage,
  effectiveStageMotion,
  openStage,
  openStageByDefault,
  setStageWorking,
  useStageMotion,
} from '../../lib/live-stage-preference';
import { isLivePhase } from '../../lib/live-stage-view';
import { canStopAllTeamWork } from '../../lib/team-progress';
import { useTheme } from '../../lib/theme';
import type { ApprovalSummary } from '../../types/sprint-coder';

const NO_APPROVALS: readonly ApprovalSummary[] = [];

/** The Task's stage, rebuilt only when one of the records it is made from changes. */
function useLiveStage(taskId: string): LiveStageState {
  const tasks = useAppStore((s) => s.tasks);
  const turn = useAppStore((s) => s.turnByTask[taskId]);
  const messages = useAppStore((s) => s.messagesByTask[taskId]);
  const turnOutcomes = useAppStore((s) => s.turnOutcomesByTask[taskId]);
  const interrupted = useAppStore((s) => s.interruptedTurnIdsByTask[taskId]);
  const canceled = useAppStore((s) => s.canceledTurnIdsByTask[taskId]);
  const failed = useAppStore((s) => s.latestFailedTurnIdByTask[taskId]);
  const commands = useAppStore((s) => s.commandsByTask[taskId]);
  const images = useAppStore((s) => s.imagesByTask[taskId]);
  const fileChanges = useAppStore((s) => s.fileChangesByTask[taskId]);
  const approvals = useAppStore((s) => s.approvalsByTask[taskId]);
  const team = useAppStore((s) => s.teamByTask[taskId]);
  return useMemo(
    () => buildLiveStage(liveStageInput(useAppStore.getState(), taskId)),
    // The store is read whole inside; these are the parts of it the stage is made from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      taskId,
      tasks,
      turn,
      messages,
      turnOutcomes,
      interrupted,
      canceled,
      failed,
      commands,
      images,
      fileChanges,
      approvals,
      team,
    ],
  );
}

function focusSoon(selector: string): void {
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }),
  );
}

const COMPOSER = '[data-testid="composer-textarea"]';

/**
 * The stage with the theme and the motion in force. Only mounted while the stage is on screen, so
 * a conversation with the stage closed asks nothing of the OS's motion setting.
 */
function ShownStage(props: Omit<ComponentProps<typeof LiveStage>, 'theme' | 'motion'>) {
  const theme = useTheme();
  const reduced = useReducedStageMotion();
  const motion = effectiveStageMotion(useStageMotion(), reduced);
  return <LiveStage {...props} theme={theme} motion={motion} />;
}

/**
 * The live stage of the selected Task, or — while it is closed and work is going on — the way into
 * it above the conversation. It never takes the screen from a conversation by itself, with one
 * exception the person can switch off by closing it: Team work opens on the stage.
 */
export function LiveStageHost({
  taskId,
  showing,
  onOpenTeam,
}: {
  taskId: string;
  /** Whether the stage is on screen now (App decides: the person's choice, and no Team Canvas). */
  showing: boolean;
  onOpenTeam: () => void;
}) {
  const stage = useLiveStage(taskId);
  const approvals = useAppStore((s) => s.approvalsByTask[taskId]) ?? NO_APPROVALS;
  const pending = useMemo(() => approvals.filter(({ state }) => state === 'pending'), [approvals]);
  const resolving = useAppStore((s) => s.resolvingApprovalIds);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const cancelActiveTurn = useAppStore((s) => s.cancelActiveTurn);
  const stopAllTeamWorkers = useAppStore((s) => s.stopAllTeamWorkers);
  const team = useAppStore((s) => s.teamByTask[taskId]);
  const teamBusy = useAppStore((s) => s.teamBusy);
  const turnStatus = useAppStore((s) => s.turnByTask[taskId]?.status);

  const live = isLivePhase(stage.phase);
  const teamWork = live && stage.lanes.some(({ role }) => role !== 'leader');
  useEffect(() => {
    setStageWorking(taskId, live);
    if (teamWork) openStageByDefault(taskId);
    return () => setStageWorking(taskId, false);
  }, [live, teamWork, taskId]);

  // The same stops the conversation and the Team views use: the whole Team when there is one, the
  // Task's own Turn otherwise.
  const canStop =
    team != null
      ? canStopAllTeamWork({ detail: team, leaderTurnStatus: turnStatus, teamBusy })
      : turnStatus === 'running';
  const stop = useCallback(() => {
    if (team != null) void stopAllTeamWorkers(taskId);
    else void cancelActiveTurn(taskId);
  }, [cancelActiveTurn, stopAllTeamWorkers, taskId, team]);

  const back = useCallback(() => {
    dismissStage(taskId);
    focusSoon('[data-testid="stage-toggle"]');
  }, [taskId]);
  const toComposer = useCallback(() => {
    dismissStage(taskId);
    focusSoon(COMPOSER);
  }, [taskId]);
  const toResume = useCallback(() => {
    dismissStage(taskId);
    requestAnimationFrame(() =>
      (
        document.querySelector<HTMLElement>('[data-testid="resume-turn"] button') ??
        document.querySelector<HTMLElement>(COMPOSER)
      )?.focus(),
    );
  }, [taskId]);

  if (showing)
    return (
      <ShownStage
        stage={stage}
        approvals={pending}
        resolving={resolving}
        onDecision={(approvalId, decision, userInputSelection, grantScope) =>
          resolveApproval(taskId, approvalId, decision, userInputSelection, grantScope)
        }
        canStop={canStop}
        onStop={stop}
        onBack={back}
        onContinue={toComposer}
        onResume={toResume}
        onOpenTeam={team != null ? onOpenTeam : undefined}
      />
    );
  if (!live) return null;
  const finished = stage.lanes.filter(
    ({ role, status }) => role !== 'leader' && status === 'completed',
  ).length;
  const workers = stage.lanes.filter(({ role }) => role !== 'leader').length;
  return (
    <div
      className="stage-entry"
      role="region"
      aria-label="進行画面への入口"
      data-testid="stage-entry"
      data-phase={stage.phase}
    >
      <span className="stage-entry-dot" aria-hidden="true" />
      <span className="stage-entry-text">
        <b>{stage.approvals.length > 0 ? '承認を待っています' : '作業が進んでいます'}</b>
        <span>
          {workers > 0 ? `担当 ${finished} / ${workers} 終了 · ` : ''}
          届いた成果 {stage.artifacts.length}
        </span>
      </span>
      <button
        type="button"
        className="stage-entry-open"
        data-testid="stage-entry-open"
        onClick={() => openStage(taskId)}
      >
        進行画面を開く
      </button>
    </div>
  );
}
