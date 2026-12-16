import { describe, expect, it } from 'vitest';
import { projectPersistentTurn } from './persistent-turn-projection';

describe('persistent turn replay after Stop', () => {
  const identity = { taskId: 'A', turnId: 'first' };
  const accepted = { ...identity, seq: 11, startedAtMs: 20000, deadlineAtMs: 620000 };
  const stopping = { ...identity, state: 'canceling', lastSeq: 12 } as const;

  it('keeps a pending Stop through expiry until a terminal record wins', () => {
    expect(projectPersistentTurn(stopping, accepted, 619999)).toEqual({
      state: 'canceling',
      elapsedMs: 599999,
      remainingMs: 1,
    });
    expect(projectPersistentTurn(stopping, accepted, 620001)).toEqual({
      state: 'canceling',
      elapsedMs: 600001,
      remainingMs: 0,
    });
    const expired = {
      ...stopping,
      state: 'stop_unconfirmed',
      terminalSeq: 13,
      lastSeq: 21,
    } as const;
    expect(projectPersistentTurn(expired, accepted, 620002)).toEqual({ state: 'stop_unconfirmed' });
    expect(projectPersistentTurn(expired, { ...accepted, seq: 14 }, 620003)).toBeUndefined();
  });

  it('does not transfer an old Stop to a replacement turn or a reselected task', () => {
    const original = {
      ...stopping,
      state: 'stop_confirmed',
      terminalSeq: 13,
      lastSeq: 24,
    } as const;
    const next = { ...stopping, turnId: 'second', state: 'running', lastSeq: 24 } as const;
    const replacement = { ...accepted, turnId: 'second', seq: 20, startedAtMs: 90000 };
    expect(projectPersistentTurn(next, accepted, 91000)).toBeUndefined();
    expect(projectPersistentTurn(original, replacement, 91000)).toBeUndefined();
    expect(projectPersistentTurn({ ...next, taskId: 'B' }, replacement, 91000)).toBeUndefined();
    expect(projectPersistentTurn(next, replacement, 91000)).toEqual({
      state: 'running',
      elapsedMs: 1000,
      remainingMs: 529000,
    });
    expect(projectPersistentTurn(original, accepted, 91000)).toEqual({ state: 'stop_confirmed' });
  });
});
