import { describe, expect, it } from 'vitest';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import { trustedPersistentOutcomes } from './persistent-outcome';

const entry = (
  turnId: string,
  terminal: Record<string, unknown> | undefined,
  acceptance: Record<string, unknown> = {},
) =>
  ({
    acceptance: { taskId: 'task', turnId, seq: 1, deadlineAtMs: 1_000, ...acceptance },
    ...(terminal === undefined ? {} : { terminal: { seq: 5, ...terminal } }),
  }) as unknown as PersistentHistoryEntry;

const deadline = { state: 'failed', deadlineReached: true };
const failed = new Map([['turn-1', 'failed']]);

describe('trustedPersistentOutcomes', () => {
  it('reads a deadline for a failed Turn that was given one', () => {
    expect([
      ...trustedPersistentOutcomes([entry('turn-1', deadline)], 'task', 5, failed, {}),
    ]).toEqual([['turn-1', 'deadline_reached']]);
    // A recorded reason marks the Turn as failed just as well.
    expect(
      trustedPersistentOutcomes([entry('turn-1', deadline)], 'task', 5, undefined, {
        'turn-1': 'cli_failed',
      }).get('turn-1'),
    ).toBe('deadline_reached');
  });

  it('trusts nothing the records do not bear out', () => {
    const read = (
      history: PersistentHistoryEntry[],
      lastSeq = 5,
      outcomes: ReadonlyMap<string, string> | undefined = failed,
    ) => trustedPersistentOutcomes(history, 'task', lastSeq, outcomes, {}).size;
    // No end yet, an end the Renderer has not seen, another Task, and a Turn not known to have failed.
    expect(read([entry('turn-1', undefined)])).toBe(0);
    expect(read([entry('turn-1', deadline)], 4)).toBe(0);
    expect(read([entry('turn-1', deadline, { taskId: 'other' })])).toBe(0);
    expect(read([entry('turn-1', deadline)], 5, new Map())).toBe(0);
    // No deadline was set, the recorded outcome differs, and the Turn has two entries.
    expect(read([entry('turn-1', deadline, { deadlineAtMs: undefined })])).toBe(0);
    expect(read([entry('turn-1', deadline)], 5, new Map([['turn-1', 'canceled']]))).toBe(0);
    expect(read([entry('turn-1', deadline), entry('turn-1', deadline)])).toBe(0);
  });

  it('reads how a stop ended', () => {
    expect(
      trustedPersistentOutcomes(
        [entry('turn-2', { state: 'canceled', stopOutcome: 'stop_confirmed' })],
        'task',
        9,
        new Map([['turn-2', 'canceled']]),
        undefined,
      ).get('turn-2'),
    ).toBe('stop_confirmed');
  });
});
