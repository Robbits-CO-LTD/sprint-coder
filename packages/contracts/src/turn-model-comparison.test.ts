import { describe, expect, it } from 'vitest';
import {
  comparedTurnCompletionSchema,
  taskIdPayloadSchema,
  turnEventSchema,
  turnSnapshotSchema,
  turnSubscriptionInputSchema,
  type ComparedTurnCompletion,
} from './index';
import {
  comparisonEventSchema,
  comparisonOptions,
  comparisonSnapshotInputSchema,
  comparisonSnapshotResponseSchema,
  comparisonSnapshotSchema,
  comparisonSubscriptionInputSchema,
  projectComparisonEvents,
  projectComparisonSnapshot,
} from './turn-model-comparison';

const taskId = 'task';
const request = { taskId, ...comparisonOptions(true, 1) };
const snapshot = turnSnapshotSchema.parse({
  activeTurn: null,
  lastSeq: 5,
  queued: [],
  contextUsage: { usedTokens: 0, hardCapTokens: 32000, fragments: [] },
});

function completion(seq: number, reported: string | null = 'beta') {
  const owner = { taskId, turnId: 'turn-' + seq };
  const message = {
    ...owner,
    id: 'answer-' + seq,
    author: 'assistant',
    content: 'answer',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  return comparedTurnCompletionSchema.parse({
    ...owner,
    seq,
    type: 'turn.completed',
    state: 'completed',
    message,
    diff: [],
    resolvedModel: reported ?? 'alpha',
    modelComparison: { ...owner, messageId: message.id, selected: 'alpha', reported },
  });
}
const first = completion(2, null);
const last = completion(5);
const prior = { ...first.modelComparison, seq: first.seq };
const final = { ...last.modelComparison, seq: last.seq };
const { modelComparison: _pair, ...live } = last;
const { resolvedModel: _resolution, ...stored } = live;

describe('opt-in turn model comparison', () => {
  it('requires explicit support and version without relaxing either existing request', () => {
    for (const version of [undefined, null, '1', 0, 2, true]) {
      expect(comparisonOptions(true, version)).toEqual({});
    }
    expect(comparisonOptions(false, 1)).toEqual({});
    expect(request).toEqual({ taskId, modelComparisonVersion: 1 });
    for (const schema of [comparisonSnapshotInputSchema, comparisonSubscriptionInputSchema]) {
      expect(schema.parse({ taskId })).toEqual({ taskId });
      expect(schema.parse(request)).toEqual(request);
      expect(schema.safeParse({ ...request, modelComparisonVersion: 2 }).success).toBe(false);
      expect(schema.safeParse({ ...request, extra: true }).success).toBe(false);
    }
    expect(taskIdPayloadSchema.safeParse(request).success).toBe(false);
    expect(turnSubscriptionInputSchema.safeParse(request).success).toBe(false);
    expect(comparisonSnapshotInputSchema.safeParse({ ...request, afterSeq: 1 }).success).toBe(
      false,
    );
    expect(comparisonSubscriptionInputSchema.parse({ ...request, afterSeq: 2 }).afterSeq).toBe(2);
  });

  it('adds only the owned pairs, preserving all snapshot fields and missing reports', () => {
    const schema = comparisonSnapshotSchema(taskId);
    const extended = projectComparisonSnapshot(request, snapshot, [first, last]);
    expect(extended).toEqual({ ...snapshot, modelComparisons: [prior, final] });
    expect(comparisonSnapshotResponseSchema.parse(extended)).toEqual(extended);
    expect(schema.parse(extended)).toEqual(extended);
    expect(schema.parse(snapshot)).toEqual(snapshot);
    expect(turnSnapshotSchema.safeParse(extended).success).toBe(false);
    expect(projectComparisonSnapshot({ taskId }, snapshot, [first])).toBe(snapshot);
    expect(projectComparisonSnapshot(request, snapshot, undefined)).toBe(snapshot);
    expect(projectComparisonSnapshot(request, snapshot, [])).toEqual({
      ...snapshot,
      modelComparisons: [],
    });
    expect(projectComparisonSnapshot({ ...request, taskId: 'other' }, snapshot, [first])).toBe(
      snapshot,
    );
    expect(projectComparisonSnapshot(request, snapshot, [completion(6)])).toBe(snapshot);
    expect(comparisonSnapshotSchema('other').safeParse(extended).success).toBe(false);
    expect(snapshot).not.toHaveProperty('modelComparisons');
  });

  it('rejects duplicated turn, answer or sequence, crossed owners and unsafe extras', () => {
    for (const change of [
      { taskId: 'other' },
      { messageId: prior.messageId },
      { turnId: prior.turnId },
      { seq: 1 },
      { seq: 2 },
      { seq: 6 },
      { seq: 4.5 },
      { reported: 'sk-fixture' },
      { text: 'unexpected' },
    ]) {
      const invalid = { ...snapshot, modelComparisons: [prior, { ...final, ...change }] };
      expect(comparisonSnapshotResponseSchema.safeParse(invalid).success).toBe(false);
      expect(comparisonSnapshotSchema(taskId).safeParse(invalid).success).toBe(false);
    }
    const reusedAnswer = comparedTurnCompletionSchema.parse({
      ...last,
      message: { ...last.message, id: first.message.id },
      modelComparison: { ...last.modelComparison, messageId: first.message.id },
    });
    for (const rows of [
      [last, first],
      [first, first],
      [first, reusedAnswer],
    ]) {
      expect(projectComparisonSnapshot(request, snapshot, rows)).toBe(snapshot);
      expect(projectComparisonEvents(request, [stored], rows)).toEqual([stored]);
    }
  });

  it('projects one replay or first live success at the original sequence for each opted-in receiver', () => {
    const stage = turnEventSchema.parse({
      taskId,
      turnId: last.turnId,
      seq: 4,
      type: 'stage.changed',
      stage: 'synthesizing',
    });
    const replay = [stage, stored];
    const sub = { ...request, afterSeq: 3 };
    expect(projectComparisonEvents(sub, replay, [last])).toEqual([stage, last]);
    const mixed = [firstWithoutPair(), stage, stored];
    expect(projectComparisonEvents(request, mixed, [first, last])).toEqual([first, stage, last]);
    expect(projectComparisonEvents(request, mixed, [last])).toEqual([
      firstWithoutPair(),
      stage,
      last,
    ]);
    expect(projectComparisonEvents(sub, [live], [last])).toEqual([last]);
    expect(projectComparisonEvents({ taskId }, replay, [last])).toBe(replay);
    expect(projectComparisonEvents(sub, replay, undefined)).toBe(replay);
    expect(projectComparisonEvents(sub, replay, [])).toBe(replay);
    expect(projectComparisonEvents({ ...request, afterSeq: 5 }, replay, [last])).toBe(replay);
    expect(projectComparisonEvents(request, [firstWithoutPair()], [first])).toEqual([first]);
    expect(comparisonEventSchema(taskId).parse(stored)).toEqual(stored);
    expect(comparisonEventSchema(taskId).parse(last)).toEqual(last);
    expect(turnEventSchema.safeParse(last).success).toBe(false);
    expect(comparisonEventSchema('other').safeParse(last).success).toBe(false);
    expect(comparisonEventSchema(taskId).safeParse({ ...last, state: 'failed' }).success).toBe(
      false,
    );
    expect(replay[1]).not.toHaveProperty('resolvedModel');
  });

  it('keeps legacy completions intact on mismatch or refusal', () => {
    const mismatches: ComparedTurnCompletion[] = [
      { ...last, seq: 4 },
      { ...last, taskId: 'other' },
      { ...last, turnId: first.turnId },
      { ...last, message: { ...last.message, content: 'other' } },
      { ...last, modelComparison: { ...last.modelComparison, messageId: 'other' } },
    ];
    for (const candidate of mismatches)
      expect(projectComparisonEvents(request, [stored], [candidate])).toEqual([stored]);
    for (const event of [
      { ...live, resolvedModel: 'other' },
      { ...stored, state: 'failed' as const },
      { ...stored, taskId: 'other' },
      { ...stored, seq: 6 },
    ])
      expect(projectComparisonEvents(request, [event], [last])).toEqual([event]);
    const other = firstWithoutPair();
    for (const repeated of [
      [stored, { ...stored, seq: 6 }],
      [stored, { ...other, seq: 6, message: { ...other.message, id: stored.message.id } }],
      [stored, { ...other, seq: stored.seq }],
      [stored, other],
    ])
      expect(projectComparisonEvents(request, repeated, [last])).toBe(repeated);
  });
});

function firstWithoutPair() {
  const { modelComparison: _ignored, ...event } = first;
  return event;
}
