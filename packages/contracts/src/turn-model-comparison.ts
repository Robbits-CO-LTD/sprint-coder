import { z } from 'zod';
import {
  comparedTurnCompletionSchema,
  taskIdPayloadSchema,
  turnEventSchema,
  turnSnapshotSchema,
  turnSubscriptionInputSchema,
  type ComparedTurnCompletion,
  type TurnEvent,
  type TurnSnapshot,
} from './index';

const version = { modelComparisonVersion: z.literal(1) };

// The caller must independently establish support before opting this request in.
export function comparisonOptions(supported: boolean, requestedVersion: unknown) {
  return supported === true && requestedVersion === 1 ? { modelComparisonVersion: 1 as const } : {};
}

export const comparisonSnapshotInputSchema = z.union([
  taskIdPayloadSchema,
  taskIdPayloadSchema.extend(version),
]);
export const comparisonSubscriptionInputSchema = z.union([
  turnSubscriptionInputSchema,
  turnSubscriptionInputSchema.extend(version),
]);

const entrySchema = comparedTurnCompletionSchema.shape.modelComparison.extend({
  seq: z.number().int().positive(),
});
type Entry = z.infer<typeof entrySchema>;

function validEntries(taskId: string, entries: readonly Entry[], after: number, through: number) {
  const turns = new Set<string>();
  const answers = new Set<string>();
  let previous = after;
  for (const entry of entries) {
    if (
      entry.taskId !== taskId ||
      entry.seq <= previous ||
      entry.seq > through ||
      turns.has(entry.turnId) ||
      answers.has(entry.messageId)
    )
      return false;
    previous = entry.seq;
    turns.add(entry.turnId);
    answers.add(entry.messageId);
  }
  return true;
}

// Extend the installed snapshot, including any independently added history fields.
const extendedSnapshot = turnSnapshotSchema.extend({ modelComparisons: z.array(entrySchema) });
// The handler registers before a task is known. The receiving call also checks its own task.
export const comparisonSnapshotResponseSchema = z.union([
  turnSnapshotSchema,
  extendedSnapshot.refine(
    ({ modelComparisons: entries, lastSeq }) =>
      !entries[0] || validEntries(entries[0].taskId, entries, 0, lastSeq),
  ),
]);
export function comparisonSnapshotSchema(taskId: string) {
  return comparisonSnapshotResponseSchema.refine(
    (value) =>
      !('modelComparisons' in value) ||
      value.modelComparisons.every((entry) => entry.taskId === taskId),
  );
}

const eventSchema = z.union([turnEventSchema, comparedTurnCompletionSchema]);
export function comparisonEventSchema(taskId: string) {
  return eventSchema.refine((event) => event.taskId === taskId);
}

function entriesFor(
  taskId: string,
  candidates: readonly ComparedTurnCompletion[],
  after: number,
  through: number,
): Entry[] | undefined {
  const entries: Entry[] = [];
  for (const candidate of candidates) {
    const result = comparedTurnCompletionSchema.safeParse(candidate);
    if (!result.success) return undefined;
    entries.push({ ...result.data.modelComparison, seq: result.data.seq });
  }
  return validEntries(taskId, entries, after, through) ? entries : undefined;
}

// Missing evidence (including a failed comparison read) leaves the original response intact.
export function projectComparisonSnapshot(
  input: z.infer<typeof comparisonSnapshotInputSchema>,
  snapshot: TurnSnapshot & { modelComparisons?: never },
  candidates: readonly ComparedTurnCompletion[] | undefined,
): TurnSnapshot | z.infer<typeof extendedSnapshot> {
  if (!('modelComparisonVersion' in input) || input.modelComparisonVersion !== 1 || !candidates)
    return snapshot;
  const entries = entriesFor(input.taskId, candidates, 0, snapshot.lastSeq);
  return entries ? { ...snapshot, modelComparisons: entries } : snapshot;
}

// Replay and live use the same rule. Only the comparison and the verified resolution
// may come from the candidate. Ordering, message, work and diff stay with the original.
export function projectComparisonEvents(
  input: z.infer<typeof comparisonSubscriptionInputSchema>,
  events: readonly (TurnEvent & { modelComparison?: never })[],
  candidates: readonly ComparedTurnCompletion[] | undefined,
): readonly (TurnEvent | ComparedTurnCompletion)[] {
  if (
    !('modelComparisonVersion' in input) ||
    input.modelComparisonVersion !== 1 ||
    !candidates?.length
  )
    return events;
  const after = input.afterSeq ?? 0;
  if (!entriesFor(input.taskId, candidates, after, events.at(-1)?.seq ?? 0)) return events;
  let previous = after;
  const turns = new Set<string>();
  const answers = new Set<string>();
  const completions = new Map(candidates.map((candidate) => [candidate.seq, candidate]));
  const result: (TurnEvent | ComparedTurnCompletion)[] = [];
  for (const event of events) {
    if (event.taskId !== input.taskId || event.seq <= previous) return events;
    previous = event.seq;
    if (event.type !== 'turn.completed') {
      result.push(event);
      continue;
    }
    if (turns.has(event.turnId) || (event.message && answers.has(event.message.id))) return events;
    turns.add(event.turnId);
    if (event.message) answers.add(event.message.id);
    const match = completions.get(event.seq);
    if (
      !match ||
      event.state !== 'completed' ||
      event.turnId !== match.turnId ||
      event.message?.id !== match.message.id ||
      event.message.content !== match.message.content ||
      (event.resolvedModel !== undefined && event.resolvedModel !== match.resolvedModel)
    ) {
      result.push(event);
      continue;
    }
    const compared = comparedTurnCompletionSchema.safeParse({
      ...event,
      ...(match.resolvedModel === undefined ? {} : { resolvedModel: match.resolvedModel }),
      modelComparison: match.modelComparison,
    });
    result.push(compared.success ? compared.data : event);
  }
  return result;
}
