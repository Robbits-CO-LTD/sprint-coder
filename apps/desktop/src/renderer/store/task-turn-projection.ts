import type { TurnDisplayOrder, TurnProgress } from '@sprint-coder/contracts';
import type { QueuedInput, TurnEvent, TurnSnapshot, TurnStage } from '../types/sprint-coder';
import { advanceStageIndex } from '../lib/turn-progress';

export type TurnStatus =
  'running' | 'canceling' | 'completed' | 'canceled' | 'failed' | 'interrupted';

export type TurnRuntimeState = {
  turnId: string;
  stage: TurnStage;
  progress?: TurnProgress;
  /** A restored launch wait also needs the command list; a missed start may precede this cut. */
  restoredCommandId?: string;
  /** Main が Turn を受理してから Runtime が最初のステージを通知するまで。 */
  runtimeStarting: boolean;
  /** Highest stage index reached, clamped so it never decreases (issue #16). `stage` alone is not
   * enough: `waiting_approval` sits between `executing` and `synthesizing` in STAGE_ORDER, so a turn
   * that returns to `executing` for a later tool would make a stage-derived gauge walk backwards. */
  reachedStageIndex: number;
  status: TurnStatus;
  startedAt: number;
  /** Set when the terminal event arrives so completed-work duration freezes truthfully. Historical
   * snapshots do not currently carry this timestamp; restored turns omit it instead of guessing. */
  finishedAt?: number;
  streamingMessageId: string | null;
  streamingContent: string;
  /** A pre-order snapshot cannot replay starts at or before its lastSeq. */
  legacyCommandPlacement?: true;
};

/** One Task's Turn/queue display. Sequence recovery, Task selection and effects belong to the store.
 * reachedStageIndex, finishedAt and optimistic canceling are not persisted facts. */
export type TaskTurnProjection = {
  turn: TurnRuntimeState | undefined;
  queued: QueuedInput[];
};

export type TaskTurnEvent = Extract<
  TurnEvent,
  {
    type:
      | 'turn.accepted'
      | 'stage.changed'
      | 'turn.progress'
      | 'approval.requested'
      | 'message.delta'
      | 'turn.completed'
      | 'queue.changed';
  }
>;

export function hydrateTaskTurn(
  snapshot: Pick<TurnSnapshot, 'activeTurn' | 'queued' | 'displayOrders' | 'knownTurnIds'>,
): TaskTurnProjection {
  const active = snapshot.activeTurn;
  return {
    turn: active
      ? {
          turnId: active.turnId,
          stage: active.stage,
          ...(active.progress && { progress: active.progress }),
          ...(active.progress?.phase === 'operation' &&
            active.progress.kind === 'command' && { restoredCommandId: active.progress.id }),
          runtimeStarting: active.runtimeStarting ?? false,
          // A snapshot cannot recover the highest stage visited before its current stage.
          reachedStageIndex: advanceStageIndex(0, active.stage),
          status: 'running',
          startedAt: active.startedAtEpochMs,
          streamingMessageId: active.messageId,
          streamingContent: active.streamedText,
          // Current Main omits empty orders but always includes the snapshot's Turn IDs.
          ...(snapshot.displayOrders === undefined &&
            snapshot.knownTurnIds === undefined && {
              legacyCommandPlacement: true as const,
            }),
        }
      : undefined,
    queued: snapshot.queued,
  };
}

export function applyTaskTurnEvent(
  current: TaskTurnProjection,
  event: TaskTurnEvent,
  receivedAt: number,
): TaskTurnProjection {
  const turn = current.turn;
  switch (event.type) {
    case 'queue.changed':
      return { ...current, queued: event.queued };
    case 'turn.accepted':
      return {
        ...current,
        turn: {
          turnId: event.turnId,
          stage: 'understanding',
          runtimeStarting: true,
          reachedStageIndex: 0,
          status: 'running',
          // Main creates the user message and Turn with the same persisted timestamp.
          startedAt: Date.parse(event.userMessage.createdAt),
          streamingMessageId: null,
          streamingContent: '',
        },
      };
    case 'approval.requested':
      // A pending stop can fail; keep the matching Turn's stage ready to restore.
      return turn?.turnId === event.turnId &&
        (turn.status === 'running' || turn.status === 'canceling')
        ? { ...current, turn: { ...turn, stage: 'waiting_approval' } }
        : current;
    case 'turn.progress':
      if (
        turn?.turnId !== event.turnId ||
        (turn.status !== 'running' && turn.status !== 'canceling') ||
        (turn.stage !== 'executing' && turn.stage !== 'waiting_approval') ||
        (turn.progress && turn.progress.round > event.progress.round)
      )
        return current;
      return { ...current, turn: { ...turn, progress: event.progress } };
    case 'stage.changed':
      return turn?.turnId === event.turnId
        ? {
            ...current,
            turn: {
              ...turn,
              stage: event.stage,
              ...(event.stage !== 'executing' &&
                turn.progress && {
                  progress: { phase: 'idle' as const, round: turn.progress.round },
                }),
              runtimeStarting: false,
              reachedStageIndex: advanceStageIndex(turn.reachedStageIndex, event.stage),
            },
          }
        : current;
    case 'message.delta':
      return turn?.turnId === event.turnId
        ? {
            ...current,
            turn: {
              ...turn,
              streamingMessageId: turn.streamingMessageId ?? event.messageId,
              streamingContent: turn.streamingContent + event.delta,
            },
          }
        : current;
    case 'turn.completed': {
      // Keep terminal UI data for RunCard/Timeline even though snapshots have no active Turn.
      if (turn?.turnId !== event.turnId) return current;
      const { progress: _progress, restoredCommandId: _commandId, ...settled } = turn;
      return { ...current, turn: { ...settled, status: event.state, finishedAt: receivedAt } };
    }
  }
}

export type DisplaySlice =
  | { kind: 'text'; seq: number; content: string }
  | { kind: 'command'; seq: number; commandId: string };

/** Recover the exact stream that splitAssistantConclusion stored in two columns.
 * Never infer a prefix by searching for the answer: it may repeat an explanation.
 * Return null for sparse legacy data or a rewritten conclusion. */
export function projectDisplaySlices(
  order: TurnDisplayOrder,
  message: { id: string; content: string; workContent?: string | null } | undefined,
  commandIds: ReadonlySet<string>,
  safeBoundary: (text: string) => (offset: number) => number,
): DisplaySlice[] | null {
  let length = 0;
  const remaining = new Set(commandIds);
  for (const part of order.parts) {
    if (part.kind === 'text') {
      if (part.messageId !== message?.id) return null;
      length += part.length;
    } else if (!remaining.delete(part.commandId)) return null;
  }
  if (remaining.size) return null;
  const work = message?.workContent ?? '';
  const answer = message?.content ?? '';
  const conclusion = order.conclusion;
  const cancel = conclusion && 'kind' in conclusion ? conclusion : undefined;
  const proof = conclusion && 'summary' in conclusion ? conclusion : undefined;
  if (
    cancel &&
    (message?.id !== cancel.messageId ||
      message.workContent != null ||
      cancel.seq <= order.throughSeq ||
      !answer ||
      (length > 0 && (!answer.startsWith('\n\n', length) || answer.length <= length + 2)))
  )
    return null;
  // A replacement summary has no source seq. The row renders it after the
  // last card as a separate block, without assigning it a stream offset.
  const kept = cancel ? answer.slice(0, length) : proof?.summary ? '' : answer;
  const limit = proof?.retained ?? length;
  if (proof && (!message || !answer || limit >= length || (proof.summary && limit !== work.length)))
    return null;
  const gap = limit - work.length - kept.length;
  if (gap !== 0 && !(gap === 2 && (work.length > 0 || proof))) return null;
  const text = work + (gap === 2 ? '\n\n' : '') + kept;
  let boundary: ((offset: number) => number) | undefined;
  const result: DisplaySlice[] = [];
  let offset = 0;
  let emitted = 0;
  let startSeq = 0;
  for (const part of order.parts) {
    if (part.kind === 'text') {
      const end = Math.min(limit, offset + part.length);
      if (end > emitted && offset <= emitted) startSeq = part.seq;
      offset = end;
      continue;
    }
    const end =
      offset === 0 || offset === text.length ? offset : (boundary ??= safeBoundary(text))(offset);
    if (end > emitted) {
      result.push({ kind: 'text', seq: startSeq, content: text.slice(emitted, end) });
      emitted = end;
    }
    result.push(part);
  }
  if (offset > emitted) result.push({ kind: 'text', seq: startSeq, content: text.slice(emitted) });
  if (cancel) result.push({ kind: 'text', seq: cancel.seq, content: answer.slice(length) });
  return result;
}
