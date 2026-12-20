import { describe, expect, it } from 'vitest';
import { projectPersistentTurn } from './persistent-turn-projection';

const turn = { taskId: 'task', turnId: 'turn', lastSeq: 5, state: 'running' } as const;
const acceptance = {
  taskId: 'task',
  turnId: 'turn',
  seq: 2,
  startedAtMs: 20000,
  deadlineAtMs: 620000,
};

describe('persistent turn projection', () => {
  it('uses execution time, not creation, acceptance or the next setting', () => {
    expect(projectPersistentTurn(turn, acceptance, 80000)).toEqual({
      state: 'running',
      elapsedMs: 60000,
      remainingMs: 540000,
    });
    expect(projectPersistentTurn(turn, acceptance, 630000)).toMatchObject({
      state: 'running',
      remainingMs: 0,
    });
    expect(projectPersistentTurn(turn, acceptance, 10000)).not.toHaveProperty('elapsedMs');
  });

  it('keeps each clock optional and never borrows another turn or a future event', () => {
    const old = { taskId: 'task', turnId: 'turn', seq: 2 };
    expect(projectPersistentTurn(turn, old, 80000)).toEqual({ state: 'running' });
    expect(projectPersistentTurn(turn, { ...old, startedAtMs: 20000 }, 80000)).toEqual({
      state: 'running',
      elapsedMs: 60000,
    });
    expect(projectPersistentTurn(turn, { ...old, deadlineAtMs: 620000 }, 80000)).toEqual({
      state: 'running',
      remainingMs: 540000,
    });
    for (const other of [
      undefined,
      { ...old, taskId: 'B' },
      { ...old, turnId: 'B' },
      { ...old, seq: 6 },
    ])
      expect(projectPersistentTurn(turn, other, 80000)).toBeUndefined();
  });

  it.each(['waiting_approval', 'canceling'] as const)(
    'preserves %s without claiming a stop',
    (state) => {
      expect(projectPersistentTurn({ ...turn, state }, acceptance, 80000)).toMatchObject({
        state,
        elapsedMs: 60000,
      });
    },
  );

  it.each([
    'completed',
    'interrupted',
    'failed',
    'stop_confirmed',
    'stop_unconfirmed',
    'deadline_reached',
  ] as const)('never restarts clocks after %s', (state) => {
    const ended = { ...turn, state, terminalSeq: 5 };
    expect(projectPersistentTurn(ended, acceptance, 80000)).toEqual({ state });
    expect(projectPersistentTurn(ended, acceptance, 720000)).toEqual({ state });
    expect(projectPersistentTurn(ended, { ...acceptance, seq: 5 }, 80000)).toBeUndefined();
  });
});
