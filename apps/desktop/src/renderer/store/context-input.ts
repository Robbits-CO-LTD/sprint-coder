import type { ContextInputEvent } from '@sprint-coder/contracts';

type CompletedInput = Extract<ContextInputEvent, { type: 'complete' }>;
type Round = { sequence: number; generation: number; completed?: CompletedInput };

export type ContextInputState = {
  taskId: string;
  sendId: string;
  accepted?: string;
  result?: string;
  rounds: ReadonlyMap<string, Round>;
};

export function measuredInput(state: ContextInputState | null, taskId: string) {
  if (!state || state.taskId !== taskId || !state.result || state.result !== state.accepted)
    return undefined;
  return state.rounds.get(state.result)?.completed;
}

// The start result and the transient channel can arrive in either order. Only the local
// send that owns the Promise may select a turn from this short-lived buffer.
export function receiveContextInput(state: ContextInputState | null, event: ContextInputEvent) {
  if (!state) return null;
  if (event.type === 'invalidate') {
    const rounds = new Map(
      [...state.rounds].filter(([, round]) => round.generation >= event.generation),
    );
    return { ...state, rounds };
  }
  if (state.taskId !== event.taskId || (state.result && state.result !== event.turnId))
    return state;
  const current = state.rounds.get(event.turnId);
  const rounds = new Map(state.rounds);
  if (event.type === 'start') {
    if (current && current.sequence >= event.sequence) return state;
    rounds.set(event.turnId, { sequence: event.sequence, generation: event.generation });
  } else {
    if (
      !current ||
      current.completed ||
      current.sequence !== event.sequence ||
      current.generation !== event.generation
    )
      return state;
    rounds.set(event.turnId, { ...current, completed: event });
  }
  return { ...state, rounds };
}
