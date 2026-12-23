import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import './live-stage.css';
import { forgetRefreshAsk, LiveStage, RefreshButton } from './LiveStage';
import { useAppStore } from '../../store/appStore';
import { useTeamAutoContinue } from '../ChatSurface/TeamAutoContinueNotice';
import { usePersistentHistoryEntries } from '../usePersistentHistoryEntries';
import { buildLiveStage, liveStageInput } from '../../lib/live-stage';
import { stageRequest } from '../../lib/live-stage-graph';
import type { StageNodeResume, StageResumeHow } from '../../lib/live-stage-graph';
import type { LiveStage as LiveStageState } from '../../lib/live-stage';
import {
  useReducedStageMotion,
  dismissStage,
  effectiveStageMotion,
  openStage,
  openStageByDefault,
  settleStage,
  stageChoice,
  stepStageAside,
  useStageMotion,
  useStageOverInput,
} from '../../lib/live-stage-preference';
import { arrivedText, crewProgress, isLivePhase } from '../../lib/live-stage-view';
import { COMPOSER, composerField, watchWriting } from '../../lib/stage-writing';
import type { WritingWatch } from '../../lib/stage-writing';
import { trustedPersistentOutcomes } from '../../lib/persistent-outcome';
import { canStopAllTeamWork } from '../../lib/team-progress';
import { limitStop } from '../../lib/team-limit-text';
import {
  TeamLimitNotice,
  TeamLimitNotices,
  hasLimitNotices,
  hasWorkHeldAtLimit,
} from '../TeamLimitNotice';
import { useTheme } from '../../lib/theme';
import type { ApprovalSummary } from '../../types/sprint-coder';

const NO_APPROVALS: readonly ApprovalSummary[] = [];

/**
 * The Task's stage, rebuilt only when one of the records it is made from changes.
 *
 * `outline` is for the way in above the conversation, which shows a phase and a few counts. It
 * does not follow the reply as it streams — the Turn's record changes with every piece of text —
 * only the fields that say how the Turn stands, and it leaves each lane's text unread.
 */
function useLiveStage(
  taskId: string,
  outline: boolean,
  deadlineTurns?: ReadonlySet<string>,
): LiveStageState {
  const title = useAppStore((s) => s.tasks.find(({ id }) => id === taskId)?.title);
  const turn = useAppStore((s) => {
    const turn = s.turnByTask[taskId];
    if (!outline || turn === undefined) return turn;
    return `${turn.turnId}\n${turn.status}\n${turn.stage}\n${turn.startedAt}\n${turn.finishedAt ?? ''}`;
  });
  const messages = useAppStore((s) => s.messagesByTask[taskId]);
  const turnOutcomes = useAppStore((s) => s.turnOutcomesByTask[taskId]);
  const interrupted = useAppStore((s) => s.interruptedTurnIdsByTask[taskId]);
  const canceled = useAppStore((s) => s.canceledTurnIdsByTask[taskId]);
  const failed = useAppStore((s) => s.latestFailedTurnIdByTask[taskId]);
  const failures = useAppStore((s) => s.turnFailuresByTask[taskId]);
  const quiet = useAppStore((s) => s.quietTurnByTask[taskId]);
  const commands = useAppStore((s) => s.commandsByTask[taskId]);
  const images = useAppStore((s) => s.imagesByTask[taskId]);
  const fileChanges = useAppStore((s) => s.fileChangesByTask[taskId]);
  const approvals = useAppStore((s) => s.approvalsByTask[taskId]);
  const team = useAppStore((s) => s.teamByTask[taskId]);
  return useMemo(
    () => buildLiveStage(liveStageInput(useAppStore.getState(), taskId, deadlineTurns), outline),
    // The store is read whole inside; these are the parts of it the stage is made from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      taskId,
      outline,
      deadlineTurns,
      title,
      turn,
      messages,
      turnOutcomes,
      interrupted,
      canceled,
      failed,
      failures,
      quiet,
      commands,
      images,
      fileChanges,
      approvals,
      team,
    ],
  );
}

const NO_TURNS: ReadonlySet<string> = new Set();

/**
 * The Turns of the Task that ended at a persistent-mode deadline, read the way the conversation
 * reads them: the history is fetched when the stage opens, and again when its Turn changes how it
 * stands — not for the text that streams in between.
 */
function useDeadlineTurns(taskId: string): ReadonlySet<string> {
  const settled = useAppStore((s) => {
    const turn = s.turnByTask[taskId];
    return turn === undefined ? '' : `${turn.turnId}\n${turn.status}`;
  });
  const entries = usePersistentHistoryEntries(taskId, settled);
  // A string, so the events that keep arriving do not make a new set of the same Turns.
  const ids = useAppStore((s) =>
    entries.length === 0
      ? ''
      : [
          ...trustedPersistentOutcomes(
            entries,
            taskId,
            s.lastSeqByTask[taskId] ?? 0,
            s.turnOutcomesByTask[taskId],
            s.turnFailuresByTask[taskId],
          ),
        ]
          .flatMap(([id, outcome]) => (outcome === 'deadline_reached' ? [id] : []))
          .join('\n'),
  );
  return useMemo(() => (ids === '' ? NO_TURNS : new Set(ids.split('\n'))), [ids]);
}

function focusSoon(selector: string): void {
  requestAnimationFrame(() =>
    document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }),
  );
}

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
 * exception the person can switch off by closing it: Team work opens on the stage. While the
 * person is writing it waits, and comes when they are done — sent, or erased and left at that —
 * since the work it shows still goes on, and nothing else would tell them of it.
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
  // Kept across the stage's coming and going: an IME may be composing through both.
  const [writing] = useState(() => watchWriting(taskId));
  useEffect(() => writing.start(), [writing]);
  return showing ? (
    <OpenStage taskId={taskId} onOpenTeam={onOpenTeam} />
  ) : (
    <StageEntry taskId={taskId} writing={writing} />
  );
}

/**
 * While the stage lies over an input that has the focus, the input keeps every key. What writes —
 * a letter, an IME, a paste — makes the stage give way at once, with the text already in the
 * input: moving the focus instead would lose the first key, and an IME would miss its beginning.
 * Tab leads into the stage and Escape leaves it, as they do on the stage itself.
 */
function useInputUnderStage(taskId: string): void {
  const overInput = useStageOverInput(taskId);
  useEffect(() => {
    if (!overInput) return;
    const field = composerField();
    if (field === null || document.activeElement !== field) {
      settleStage(taskId);
      return;
    }
    const aside = () => stepStageAside(taskId);
    let leaving: ReturnType<typeof setTimeout> | undefined;
    // Another window taking the focus is not leaving: the input is still the page's own.
    const onFocusOut = () => {
      clearTimeout(leaving);
      leaving = setTimeout(() => {
        if (document.activeElement !== field) settleStage(taskId);
      }, 0);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== field) settleStage(taskId);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target !== field || event.isComposing) return;
      if (event.key !== 'Tab' && event.key !== 'Escape') return;
      // A dialog on top takes its own keys.
      if (document.querySelector('dialog[open]') !== null) return;
      // Before the input's own handling: what it would do cannot be seen under the stage.
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') dismissStage(taskId);
      else document.querySelector<HTMLElement>('.live-stage')?.focus({ preventScroll: true });
    };
    const writes = ['input', 'compositionstart', 'paste'] as const;
    for (const type of writes) field.addEventListener(type, aside);
    field.addEventListener('focusout', onFocusOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      clearTimeout(leaving);
      for (const type of writes) field.removeEventListener(type, aside);
      field.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [overInput, taskId]);
}

/** Once updates arrive again, what 取り直す asked for is over: the next loss starts anew. */
function useRefreshAskOver(taskId: string, stale: boolean): void {
  useEffect(() => {
    if (!stale) forgetRefreshAsk(taskId);
  }, [taskId, stale]);
}

function OpenStage({ taskId, onOpenTeam }: { taskId: string; onOpenTeam: () => void }) {
  const stage = useLiveStage(taskId, false, useDeadlineTurns(taskId));
  useInputUnderStage(taskId);
  // An action that failed is told on the stage itself: the conversation under it, where the app
  // otherwise shows it, is out of sight and out of reach.
  const error = useAppStore((s) => s.error);
  const dismissError = useAppStore((s) => s.dismissError);
  const approvals = useAppStore((s) => s.approvalsByTask[taskId]) ?? NO_APPROVALS;
  const pending = useMemo(() => approvals.filter(({ state }) => state === 'pending'), [approvals]);
  const resolving = useAppStore((s) => s.resolvingApprovalIds);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const cancelActiveTurn = useAppStore((s) => s.cancelActiveTurn);
  const stopAllTeamWorkers = useAppStore((s) => s.stopAllTeamWorkers);
  const team = useAppStore((s) => s.teamByTask[taskId]);
  const stopping = useAppStore((s) => s.teamStopping[taskId] === true);
  const turnStatus = useAppStore((s) => s.turnByTask[taskId]?.status);
  const resumeTeamMission = useAppStore((s) => s.resumeTeamMission);
  const resumeTeamExecutionIntegration = useAppStore((s) => s.resumeTeamExecutionIntegration);
  // The Team's updates stopped arriving: the stage says so until a new one clears it.
  const stale = useAppStore((s) => s.teamLoadFailedByTask[taskId] === true);
  const retryTeamUpdates = useAppStore((s) => s.retryTeamUpdates);
  const refresh = useCallback(() => retryTeamUpdates(taskId), [retryTeamUpdates, taskId]);
  useRefreshAskOver(taskId, stale);
  // The app's own continuation, as the conversation reads it. While a Turn is going on there is
  // nothing to wait for: the conversation shows no notice then either.
  const autoContinue = useTeamAutoContinue(taskId);
  // The message that opened this work. It only changes when the stage does: the stage is built
  // from the same Turn and the same messages.
  const request = useMemo(() => {
    const { turnByTask, messagesByTask } = useAppStore.getState();
    return stageRequest(
      { turn: turnByTask[taskId], messages: messagesByTask[taskId] ?? [] },
      stage,
    );
  }, [taskId, stage]);
  // A resume asked for on the picture. A planned job is resumed in the Team's own view, where
  // what the job left behind is reviewed first; the others are the store's own actions.
  const resumeJob = useCallback(
    (resume: StageNodeResume & { how: StageResumeHow }) => {
      if (resume.how === 'mission' && resume.missionId !== null)
        void resumeTeamMission(taskId, resume.missionId);
      else if (resume.how === 'execution-integration')
        void resumeTeamExecutionIntegration(taskId, resume.executionId);
      else onOpenTeam();
    },
    [onOpenTeam, resumeTeamExecutionIntegration, resumeTeamMission, taskId],
  );

  const stopTeamWorker = useAppStore((s) => s.stopTeamWorker);
  const stopWorker = useCallback(
    (workerId: string) => void stopTeamWorker(taskId, workerId),
    [stopTeamWorker, taskId],
  );
  const limitNoticeFor = useCallback(
    (executionId: string) => {
      const execution = team?.executions.find(({ id }) => id === executionId);
      return team == null || execution === undefined || limitStop(execution) === null ? null : (
        <TeamLimitNotice taskId={taskId} team={team} execution={execution} />
      );
    },
    [taskId, team],
  );

  // The same stops the conversation and the Team views use: the whole Team when there is one, the
  // Task's own Turn otherwise.
  const canStop =
    team != null
      ? canStopAllTeamWork({ detail: team, leaderTurnStatus: turnStatus, stopping })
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

  // Whether the app goes on by itself decides whether the work is over. Until that is known — a
  // moment, right after the stage opens — nothing is said, rather than 「完了」 and then not.
  if (autoContinue.loading && team != null && stage.phase !== 'idle' && !isLivePhase(stage.phase))
    return null;

  return (
    <ShownStage
      // A stage per Task: the picture remembers which records it has seen arrive.
      key={taskId}
      stage={stage}
      team={team ?? null}
      request={request}
      onResumeJob={team != null ? resumeJob : undefined}
      limitNotice={
        team != null && hasLimitNotices(team) ? (
          <TeamLimitNotices taskId={taskId} team={team} />
        ) : null
      }
      limitNoticeFor={team != null ? limitNoticeFor : undefined}
      onStopWorker={team != null ? stopWorker : undefined}
      approvals={pending}
      resolving={resolving}
      onDecision={(approvalId, decision, userInputSelection, grantScope) =>
        resolveApproval(taskId, approvalId, decision, userInputSelection, grantScope)
      }
      canStop={canStop}
      onStop={stop}
      error={error}
      onDismissError={dismissError}
      stale={stale}
      onRefresh={refresh}
      refreshKey={taskId}
      onBack={back}
      onContinue={toComposer}
      onResume={toResume}
      onOpenTeam={team != null ? onOpenTeam : undefined}
      autoContinue={turnStatus === 'running' ? null : autoContinue.state}
      onAutoContinueChange={autoContinue.update}
    />
  );
}

/** The way in above the conversation, while the stage is closed and work is going on. */
function StageEntry({ taskId, writing }: { taskId: string; writing: WritingWatch }) {
  const stage = useLiveStage(taskId, true);
  const stale = useAppStore((s) => s.teamLoadFailedByTask[taskId] === true);
  const retryTeamUpdates = useAppStore((s) => s.retryTeamUpdates);
  useRefreshAskOver(taskId, stale);
  // Work the app stopped at a limit goes on only when the person says so: tell them here, too.
  const stopped = useAppStore((s) => hasWorkHeldAtLimit(s.teamByTask[taskId]));
  const live = isLivePhase(stage.phase);
  const teamWork = live && stage.lanes.some(({ role }) => role !== 'leader');
  useEffect(() => {
    if (!teamWork || stageChoice(taskId) !== undefined) return;
    let pause: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      clearTimeout(pause);
      const hold = writing.holdMs();
      if (hold === 0) openStageByDefault(taskId);
      else if (Number.isFinite(hold)) pause = setTimeout(open, hold);
    };
    const stop = writing.onChange(open);
    open();
    return () => {
      clearTimeout(pause);
      stop();
    };
  }, [teamWork, taskId, writing]);

  if (!live && !stopped) return null;
  const crew = crewProgress(stage);
  return (
    <div
      className="stage-entry"
      role="region"
      aria-label="進行画面への入口"
      data-testid="stage-entry"
      data-phase={live ? stage.phase : 'waiting'}
      data-stale={stale ? '' : undefined}
    >
      <span className="stage-entry-dot" aria-hidden="true" />
      <span className="stage-entry-text">
        {/* Without updates nothing here is claimed to be going on now. */}
        <b role={stale ? 'alert' : undefined} data-testid={stale ? 'stage-entry-stale' : undefined}>
          {stale
            ? 'Team の更新が届いていません'
            : stage.approvals.length > 0
              ? '承認を待っています'
              : stopped
                ? '止まっている作業があります。続きは進行画面で選べます'
                : '作業が進んでいます'}
        </b>
        <span>
          {stale ? '最後に届いた時点 · ' : ''}
          {crew === null ? '' : `担当 ${crew.done} / ${crew.total} 終了 · `}
          届いた成果 {arrivedText(stage)}
        </span>
      </span>
      <span className="stage-entry-actions">
        {stale && (
          <RefreshButton
            className="stage-entry-refresh"
            testId="stage-entry-refresh"
            onRefresh={() => retryTeamUpdates(taskId)}
            shareKey={taskId}
          />
        )}
        <button
          type="button"
          className="stage-entry-open"
          data-testid="stage-entry-open"
          onClick={() => openStage(taskId)}
        >
          進行画面を開く
        </button>
      </span>
    </div>
  );
}
