import { expect, it } from 'vitest';
import { updateTurnModelComparison as update } from './turn-model-comparison';

const request = { taskId: 't', turnId: 'u', generation: 1, sequence: 1 };
const dispatch = {
  ...request,
  type: 'dispatch',
  eligible: true,
  selected: 'alpha',
  requested: 'alpha',
} as const;
const complete = { ...request, type: 'settle', outcome: 'completed' } as const;

function compare(selected: string, ...frames: unknown[]) {
  let state = update(undefined, { ...dispatch, selected, requested: selected });
  for (const model of frames) state = update(state, { ...request, type: 'report', model });
  const result = update(state, complete);
  if (result?.phase !== 'finished') throw new Error('no terminal state');
  return result.comparison;
}

it('keeps the final raw report distinct from a fallback, even on a re-match', () => {
  expect(compare('alpha')).toEqual({ selected: 'alpha', reported: null, resolvedModel: 'alpha' });
  expect(compare('alpha', 'beta', 'alpha')).toEqual({
    selected: 'alpha',
    reported: 'alpha',
    resolvedModel: 'alpha',
  });
  expect(compare('alpha', 'alpha', 'Beta', undefined, null, 3, '', '  ', 'x'.repeat(129))).toEqual({
    selected: 'alpha',
    reported: 'Beta',
    resolvedModel: 'Beta',
  });
  const boundary = 'a'.repeat(128);
  expect(compare(boundary, boundary)).toEqual({
    selected: boundary,
    reported: boundary,
    resolvedModel: boundary,
  });
});

it.each([
  '../model',
  'C:\\models\\a',
  'https://example.invalid',
  'sk-fixture',
  'ASIA-fixture',
  'a\nb',
  'model\u202e',
  'x'.repeat(129),
])('withholds unsafe IDs before exposing any state (%#)', (value) => {
  const state = update(undefined, { ...dispatch, selected: value, requested: value });
  expect(state).toEqual({
    ...request,
    phase: 'pending',
    candidate: { selected: null, reported: null },
  });
  expect(compare(value, value)).toEqual({ selected: null, reported: null, resolvedModel: null });
  expect(compare(value, 'beta')).toEqual({
    selected: null,
    reported: 'beta',
    resolvedModel: 'beta',
  });
  const prior = update(update(undefined, dispatch), { ...request, type: 'report', model: 'beta' });
  const next = update(prior, { ...request, type: 'report', model: value });
  if (value.length > 128) expect(next).toBe(prior);
  else
    expect(next).toEqual({
      ...request,
      phase: 'pending',
      candidate: { selected: 'alpha', reported: null },
    });
});

it('a withheld report clears the previous report, a later safe value can replace it', () => {
  expect(compare('alpha', 'beta', 'sk-fixture', null)).toEqual({
    selected: 'alpha',
    reported: null,
    resolvedModel: 'alpha',
  });
  expect(compare('alpha', 'sk-fixture', 'gamma')?.reported).toBe('gamma');
});

it('ignores stale generations, retries, duplicate starts and events from other owners', () => {
  const first = update(undefined, dispatch);
  const previous = update(first, { ...request, type: 'report', model: 'old' });
  expect(update(previous, dispatch)).toBe(previous);
  const retry = update(previous, { ...dispatch, sequence: 2 });
  expect(retry).toEqual({
    ...request,
    sequence: 2,
    phase: 'pending',
    candidate: { selected: 'alpha', reported: null },
  });
  expect(update(retry, complete)).toBe(retry);
  expect(update(retry, { ...request, type: 'report', model: 'old' })).toBe(retry);
  const current = update(retry, {
    ...dispatch,
    generation: 2,
    selected: 'beta',
    requested: 'beta',
  });
  for (const other of [
    { generation: 1, sequence: 99 },
    { generation: 2, taskId: 'other' },
    { generation: 2, turnId: 'other' },
  ]) {
    expect(update(current, { ...dispatch, ...other, sequence: 99 })).toBe(current);
    expect(update(current, { ...request, ...other, type: 'report', model: 'late' })).toBe(current);
    expect(update(current, { ...complete, ...other })).toBe(current);
  }
  const result = update(current, { ...complete, generation: 2 });
  expect(result).toEqual({
    ...request,
    generation: 2,
    phase: 'finished',
    comparison: { selected: 'beta', reported: null, resolvedModel: 'beta' },
  });
  expect(update(result, { ...dispatch, generation: 3 })).toBe(result);
});

it.each(['failed', 'interrupted', 'canceled', 'refused'] as const)(
  'discards the pair on %s',
  (outcome) => {
    const pending = update(update(undefined, dispatch), {
      ...request,
      type: 'report',
      model: 'beta',
    });
    const result = update(pending, { ...complete, outcome });
    expect(result).toEqual({ ...request, phase: 'finished' });
    expect(update(result, complete)).toBe(result);
  },
);

it('cannot revive an earlier candidate on an excluded or mismatched retry', () => {
  expect(update(undefined, complete)).toBeUndefined();
  for (const change of [{ eligible: false }, { requested: 'other' }]) {
    const state = update(update(undefined, dispatch), { ...dispatch, sequence: 2, ...change });
    const late = update(state, { ...request, sequence: 2, type: 'report', model: 'beta' });
    expect(update(late, { ...complete, sequence: 2 })).toEqual({
      ...request,
      sequence: 2,
      phase: 'finished',
    });
  }
});
