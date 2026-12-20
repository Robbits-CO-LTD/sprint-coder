import { isComparisonModelId } from '@sprint-coder/contracts';
import { assessProviderDisclosure } from './provider-disclosure-classifier';

// One state per task/turn. Sequence increases on every dispatch, including retries
// sharing an execution ID. A resumed execution gets a higher generation.
type Request = Readonly<{
  taskId: string;
  turnId: string;
  generation: number;
  sequence: number;
}>;

type Pair = Readonly<{ selected: string | null; reported: string | null }>;

type State = Request &
  (
    | { phase: 'pending'; candidate: Pair | null }
    | { phase: 'finished'; comparison?: Pair & { resolvedModel: string | null } }
  );

type Event = Request &
  (
    | { type: 'dispatch'; eligible: boolean; selected: string; requested: string }
    | { type: 'report'; model: unknown }
    | { type: 'settle'; outcome: 'completed' | 'failed' | 'canceled' | 'interrupted' | 'refused' }
  );

export function displayableId(value: unknown): string | null {
  if (!isComparisonModelId(value)) return null;
  return assessProviderDisclosure(value).classification === 'safe' ? value : null;
}

// Only feed raw model fields, never the billing fallback. Measurement uses its
// own all-frames check. Settle only at the final turn decision, not a round end.
export function updateTurnModelComparison(
  state: State | undefined,
  event: Event,
): State | undefined {
  const { taskId, turnId, generation, sequence } = event;
  if (state && (state.taskId !== taskId || state.turnId !== turnId || state.phase === 'finished'))
    return state;

  if (event.type === 'dispatch') {
    if (
      state &&
      (generation < state.generation ||
        (generation === state.generation && sequence <= state.sequence))
    )
      return state;
    const candidate =
      event.eligible && event.selected === event.requested
        ? { selected: displayableId(event.selected), reported: null }
        : null;
    return { taskId, turnId, generation, sequence, phase: 'pending', candidate };
  }

  if (!state || state.generation !== generation || state.sequence !== sequence) return state;
  if (event.type === 'report') {
    const { model } = event;
    if (!state.candidate || typeof model !== 'string' || model.length > 128 || !model.trim())
      return state;
    // A withheld report supersedes an older safe value; an absent frame does not.
    return { ...state, candidate: { ...state.candidate, reported: displayableId(model) } };
  }

  const finished = { taskId, turnId, generation, sequence, phase: 'finished' as const };
  if (event.outcome !== 'completed' || !state.candidate) return finished;
  const selected = displayableId(state.candidate.selected);
  const reported = displayableId(state.candidate.reported);
  return { ...finished, comparison: { selected, reported, resolvedModel: reported ?? selected } };
}

export type TurnModelComparison = Pair &
  Pick<Request, 'taskId' | 'turnId'> & {
    connectionId: string;
    providerId: string;
  };

// A request-local handle never travels in a provider payload or a shared event.
// Each dispatch has a new handle, even if the provider reuses an execution ID.
export function startModelReport(request: Request, model: string) {
  let state = updateTurnModelComparison(undefined, {
    ...request,
    type: 'dispatch',
    eligible: true,
    selected: model,
    requested: model,
  });
  let ambiguous = false;
  return {
    invalidateReport() {
      ambiguous = true;
    },
    report(value: unknown) {
      if (ambiguous) return;
      state = updateTurnModelComparison(state, { ...request, type: 'report', model: value });
    },
    // Preview the compatibility value without settling a tool round.
    get resolvedModel() {
      const pair = state?.phase === 'pending' ? state.candidate : undefined;
      return (ambiguous ? null : pair?.reported) ?? pair?.selected ?? null;
    },
    result() {
      const result = updateTurnModelComparison(state, {
        ...request,
        type: 'settle',
        outcome: 'completed',
      });
      const pair = result?.phase === 'finished' ? result.comparison : undefined;
      return ambiguous && pair
        ? { selected: pair.selected, reported: null, resolvedModel: pair.selected }
        : pair;
    },
  };
}

export type ModelReport = ReturnType<typeof startModelReport>;
