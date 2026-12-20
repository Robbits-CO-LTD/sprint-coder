import { expect, it } from 'vitest';
import { readPersistentTurn } from './read-persistent-turn';
import { persistentHistoryEntrySchema } from '@sprint-coder/contracts';

const acceptance = {
  type: 'turn.codex_persistent_accepted',
  taskId: 'A',
  turnId: 'T',
  seq: 3,
  startedAtMs: 20000,
  deadlineAtMs: 620000,
} as const;
const active = { taskId: 'A', turnId: 'T', lastSeq: 5, state: 'running' } as const;

it('projects the same correlated live and restored clocks; zero does not end a turn', () => {
  const live = { acceptance };
  const restored = persistentHistoryEntrySchema.parse(live);
  for (const entry of [live, restored]) {
    expect(readPersistentTurn(active, entry, 80000)).toEqual({
      state: 'running',
      elapsedMs: 60000,
      remainingMs: 540000,
    });
    expect(readPersistentTurn({ ...active, state: 'waiting_approval' }, entry, 620000)).toEqual({
      state: 'waiting_approval',
      elapsedMs: 600000,
      remainingMs: 0,
    });
    expect(readPersistentTurn({ ...active, state: 'canceling' }, entry, 630000)?.state).toBe(
      'canceling',
    );
  }
  const old = { type: acceptance.type, taskId: 'A', turnId: 'T', seq: 3 };
  expect(readPersistentTurn(active, { acceptance: old }, 80000)).toEqual({ state: 'running' });
  expect(readPersistentTurn(active, undefined, 80000)).toBeUndefined();
});

it('does not revive a clock after a terminal or infer a special reason from cancellation or failure', () => {
  for (const state of ['completed', 'failed', 'interrupted', 'canceled'] as const) {
    const turn = { ...active, state };
    const entry = { acceptance, terminal: { state, seq: 5 } };
    expect(readPersistentTurn(turn, entry, 80000)).toEqual(
      state === 'canceled' ? undefined : { state },
    );
    expect(readPersistentTurn(active, entry, 80000)).toBeUndefined();
    expect(readPersistentTurn(turn, { acceptance }, 80000)).toBeUndefined();
    expect(readPersistentTurn({ ...turn, lastSeq: 4 }, entry, 80000)).toBeUndefined();
    expect(
      readPersistentTurn(turn, { acceptance, terminal: { state, seq: 2 } }, 80000),
    ).toBeUndefined();
  }
  expect(
    readPersistentTurn(
      { ...active, state: 'failed' },
      { acceptance, terminal: { state: 'completed', seq: 4 } },
      80000,
    ),
  ).toBeUndefined();
  for (const fields of [{ taskId: 'B' }, { turnId: 'next' }, { lastSeq: 2 }, { lastSeq: NaN }])
    expect(readPersistentTurn({ ...active, ...fields }, { acceptance }, 80000)).toBeUndefined();
});
