// A runtime limit must be substantiated for this snapshot. Null includes missing or
// conflicting evidence. "none" means the specification has no such independent cap.
type Limit = {
  runtime: number | 'none' | null;
  connection?: number | null;
  user?: number | null;
};

type FinalBudget = {
  generation: number;
  context: Limit;
  input: Limit;
  output: Limit;
  finalInput: { kind: 'exact' | 'upper-bound'; tokens: number } | null;
  separateReservation: number | null;
  enforcedOutput: number | null;
};

function validTokens(value: number | null, minimum: number): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= minimum;
}

// An omitted optional restriction adds no cap. A supplied unknown one blocks judgement.
function effectiveLimit(limit: Limit): number | null {
  const { runtime, connection, user } = limit;
  if (runtime !== 'none' && !validTokens(runtime, 1)) return null;
  let cap = runtime === 'none' ? Infinity : runtime;
  for (const restriction of [connection, user]) {
    if (restriction === undefined) continue;
    if (!validTokens(restriction, 1)) return null;
    cap = Math.min(cap, restriction);
  }
  return cap;
}

/** All counts use the same tokenizer and frozen request generation. A fit grants no permission. */
export function checkWebAnswerBudget(
  snapshot: FinalBudget,
  currentGeneration: number,
): 'fits' | 'exceeded' | 'uncertain-bound' | 'unknown' {
  const { generation, finalInput, separateReservation, enforcedOutput } = snapshot;
  if (
    !validTokens(generation, 0) ||
    generation !== currentGeneration ||
    snapshot.context.runtime === 'none' ||
    !finalInput ||
    (finalInput.kind !== 'exact' && finalInput.kind !== 'upper-bound') ||
    !validTokens(finalInput.tokens, 0) ||
    !validTokens(separateReservation, 0) ||
    !validTokens(enforcedOutput, 1)
  )
    return 'unknown';

  const context = effectiveLimit(snapshot.context);
  const input = effectiveLimit(snapshot.input);
  const output = effectiveLimit(snapshot.output);
  if (context === null || input === null || output === null) return 'unknown';

  const fixed = separateReservation + enforcedOutput;
  const total = fixed + finalInput.tokens;
  if (!Number.isSafeInteger(total)) return 'unknown';
  // These constraints fail even if the actual input is smaller than its upper bound.
  if (enforcedOutput > output || fixed > context) return 'exceeded';
  if (total <= context && finalInput.tokens <= input) return 'fits';
  return finalInput.kind === 'exact' ? 'exceeded' : 'uncertain-bound';
}
