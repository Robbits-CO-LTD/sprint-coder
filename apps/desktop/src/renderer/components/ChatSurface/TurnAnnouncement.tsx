import { useEffect, useRef } from 'react';
import type { PersistentStopOutcome } from '@sprint-coder/contracts';
import {
  QUIET_TURN_ANNOUNCEMENT,
  QUIET_WORKER_ANNOUNCEMENT,
  quietWorker,
} from '../../lib/quiet-worker';
import { runningAnnouncement, STAGE_LABEL } from '../../lib/stages';
import {
  finalStateLabel,
  useAppStore,
  type CommandCardState,
  type TurnRuntimeState,
} from '../../store/appStore';

const results = {
  stop_confirmed: '持続モード · 停止確認済み',
  stop_unconfirmed: '持続モード · 停止未確認',
  deadline_reached: '持続モード · 期限に到達',
};

// Keep a single live region. Never replay a settled turn merely because its
// history was selected again, and never announce the ticking clock.
export function TurnAnnouncement({
  taskId,
  turn,
  commands,
  persistent,
  pending,
  outcome,
}: {
  taskId: string | undefined;
  turn: TurnRuntimeState | undefined;
  commands: readonly CommandCardState[];
  persistent: boolean;
  pending: boolean;
  outcome: PersistentStopOutcome | 'deadline_reached' | undefined;
}) {
  // The global announcement may still belong to another task after selection.
  // Use the selected turn's projection, including its restored stage. Composer
  // already announces a pending cancellation.
  const loading = useAppStore((s) => s.loadingMessages);
  const quiet = useAppStore(
    (s) =>
      taskId !== undefined &&
      turn !== undefined &&
      s.quietTurnByTask[taskId]?.turnId === turn.turnId,
  );
  const workerQuiet = useAppStore(
    (s) => taskId !== undefined && quietWorker(s.teamByTask[taskId]) !== null,
  );
  const stage =
    turn?.status === 'running'
      ? turn.stage === 'waiting_approval'
        ? STAGE_LABEL.waiting_approval
        : quiet
          ? QUIET_TURN_ANNOUNCEMENT
          : workerQuiet
            ? QUIET_WORKER_ANNOUNCEMENT
            : runningAnnouncement(turn, commands)
      : '';
  const region = useRef<HTMLDivElement>(null);
  const last = useRef<{
    taskId: string | undefined;
    turnId: string | undefined;
    persistent: boolean;
    pending: boolean;
    settled: boolean;
    cachedTurn?: TurnRuntimeState | undefined;
  } | null>(null);
  // The store clears acceptance at completion. Preserve it for the current
  // turn if both updates arrive before React renders again.
  useEffect(
    () =>
      useAppStore.subscribe((state, before) => {
        if (state.persistentTurnByTask === before.persistentTurnByTask) return;
        const active = last.current;
        if (
          active?.taskId &&
          active.turnId &&
          !active.settled &&
          state.persistentTurnByTask[active.taskId] === active.turnId
        ) {
          active.persistent = true;
        }
      }),
    [],
  );
  const turnId = turn?.turnId;
  const status = turn?.status;
  const finishedAt = turn?.finishedAt;
  useEffect(() => {
    const node = region.current;
    if (!node) return;
    const announce = (text: string) => {
      // Replacing even identical text nodes can trigger a second announcement.
      if (node.textContent !== text) node.textContent = text;
    };
    const previous = last.current;
    // 復元失敗でも loading は解除される。切替時のキャッシュが更新されるまで案内を待つ。
    if (loading && previous?.taskId !== taskId) {
      last.current = {
        taskId,
        turnId: undefined,
        persistent: false,
        pending: false,
        settled: false,
        cachedTurn: turn,
      };
      announce('');
      return;
    }
    if (turn !== undefined && turn === previous?.cachedTurn) {
      announce('');
      return;
    }
    const current = { taskId, turnId, persistent, pending, settled: false };
    if (!turnId || status === 'running' || status === 'canceling') {
      last.current = current;
      announce(turnId ? stage : '');
      return;
    }
    // A restored snapshot isn't a new transition. A fast live turn can start
    // and finish in a single render, with a real finishedAt but no active frame.
    const sameTurn = previous?.turnId === turnId;
    if (previous?.taskId !== taskId || (!sameTurn && finishedAt === undefined)) {
      last.current = { ...current, settled: true };
      announce('');
      return;
    }
    if (sameTurn && previous?.settled) return;
    // 終了時は通常ターンでも再読取が始まる。終了前に未確定だった場合も結果を待つ。
    const needsHistory = !sameTurn || previous?.persistent || previous?.pending;
    if (needsHistory && pending && (status === 'failed' || status === 'canceled')) {
      last.current = current;
      announce('');
      return;
    }
    last.current = { ...current, settled: true };
    const matches = outcome === 'deadline_reached' ? status === 'failed' : status === 'canceled';
    announce(outcome && matches ? results[outcome] : status ? finalStateLabel(status) : '');
  }, [taskId, turn, turnId, status, finishedAt, stage, persistent, pending, outcome, loading]);

  return <div ref={region} aria-live="polite" className="visually-hidden" />;
}
