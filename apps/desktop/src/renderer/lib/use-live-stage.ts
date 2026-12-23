import { useMemo } from 'react';
import { useAppStore } from '../store/appStore';
import { buildLiveStage, liveStageInput } from './live-stage';
import type { LiveStage as LiveStageState } from './live-stage';

/**
 * The Task's stage, rebuilt only when one of the records it is made from changes.
 *
 * `outline` is for the way in above the conversation, which shows a phase and a few counts. It
 * does not follow the reply as it streams — the Turn's record changes with every piece of text —
 * only the fields that say how the Turn stands, and it leaves each lane's text unread.
 */
export function useLiveStage(
  taskId: string,
  outline: boolean,
  deadlineTurns?: ReadonlySet<string>,
): LiveStageState;
/** With `enabled` false nothing is built: for a caller that needs the stage only at times. */
export function useLiveStage(
  taskId: string,
  outline: boolean,
  deadlineTurns: ReadonlySet<string> | undefined,
  enabled: boolean,
): LiveStageState | null;
export function useLiveStage(
  taskId: string,
  outline: boolean,
  deadlineTurns?: ReadonlySet<string>,
  enabled = true,
): LiveStageState | null {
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
    () =>
      enabled
        ? buildLiveStage(liveStageInput(useAppStore.getState(), taskId, deadlineTurns), outline)
        : null,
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
      enabled,
    ],
  );
}
