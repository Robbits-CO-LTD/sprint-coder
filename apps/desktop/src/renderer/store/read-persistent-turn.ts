import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import type { TurnStatus } from './task-turn-projection';
import { projectPersistentTurn } from './persistent-turn-projection';

// Both live acceptance and restored entries have already passed the strict event codec.
export function readPersistentTurn(
  turn: Readonly<{
    taskId: string;
    turnId: string;
    lastSeq: number;
    state: TurnStatus | 'waiting_approval';
  }>,
  entry: PersistentHistoryEntry | undefined,
  nowMs: number,
) {
  if (!entry || !Number.isSafeInteger(turn.lastSeq)) return undefined;
  const { acceptance, terminal } = entry;
  const { startedAtMs, deadlineAtMs } = acceptance;
  const timing = {
    taskId: acceptance.taskId,
    turnId: acceptance.turnId,
    seq: acceptance.seq,
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
  };
  if (terminal) {
    // Generic cancellation has no evidence of how an explicit Stop ended.
    if (
      terminal.state !== turn.state ||
      terminal.state === 'canceled' ||
      terminal.seq > turn.lastSeq
    )
      return undefined;
    return projectPersistentTurn(
      { ...turn, state: terminal.state, terminalSeq: terminal.seq },
      timing,
      nowMs,
    );
  }
  const { state } = turn;
  if (state !== 'running' && state !== 'waiting_approval' && state !== 'canceling')
    return undefined;
  return projectPersistentTurn({ ...turn, state }, timing, nowMs);
}
