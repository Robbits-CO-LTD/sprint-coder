import { describe, expect, it } from 'vitest';
import { projectPersistentHistory } from './persistent-turn-history';

const accepted = {
  type: 'turn.codex_persistent_accepted',
  taskId: 'task',
  turnId: 'first',
  seq: 2,
  startedAtMs: 20000,
  deadlineAtMs: 620000,
} as const;
const terminal = {
  type: 'turn.completed',
  taskId: 'task',
  turnId: 'first',
  seq: 9,
  state: 'completed',
  diff: [],
} as const;
function row<T extends { type: string; taskId: string; turnId: string; seq: number }>(event: T) {
  return {
    task_id: event.taskId,
    turn_id: event.turnId,
    seq: event.seq,
    type: event.type,
    payload_json: JSON.stringify(event),
  };
}
const done = {
  taskId: 'task',
  lastSeq: 9,
  activeTurnId: null,
  terminalStates: new Map([['first', 'completed']] as const),
};
const active = {
  ...done,
  lastSeq: 8,
  activeTurnId: 'first',
  terminalStates: new Map<string, never>(),
};

describe('persistent history at a task snapshot', () => {
  it('keeps sparse task sequence numbers and separates a live cut from the terminal cut', () => {
    const rows = [row(accepted), row(terminal)];
    expect(projectPersistentHistory(active, rows).get('first')).toStrictEqual({
      acceptance: accepted,
    });
    expect(projectPersistentHistory(done, rows).get('first')).toStrictEqual({
      acceptance: accepted,
      terminal: { seq: 9, state: 'completed' },
    });
    expect(projectPersistentHistory({ ...active, lastSeq: 1 }, rows).size).toBe(0);
    expect(projectPersistentHistory({ ...active, lastSeq: 9 }, rows).size).toBe(0);
  });

  it.each(['completed', 'failed', 'interrupted', 'canceled'] as const)(
    'retains only the recorded %s state, without inferring a stop or timeout',
    (state) => {
      const cut = { ...done, terminalStates: new Map([['first', state]]) };
      const untimed = { type: accepted.type, taskId: 'task', turnId: 'first', seq: 2 };
      const rows = [row(untimed), row({ ...terminal, state })];
      expect(projectPersistentHistory(cut, rows).get('first')).toStrictEqual({
        acceptance: untimed,
        terminal: { seq: 9, state },
      });
    },
  );

  it('does not recover an acceptance that was never stored', () => {
    expect(projectPersistentHistory(active, []).size).toBe(0);
  });

  it('does not fabricate clocks from old history or turn a missing terminal into activity', () => {
    expect(projectPersistentHistory(done, [row(terminal)]).size).toBe(0);
    expect(projectPersistentHistory(done, [row(accepted)]).size).toBe(0);
  });

  it('recovers a durable acceptance without a live notification and ignores identical repeats', () => {
    const stored = row(accepted);
    expect(projectPersistentHistory(active, [stored, stored]).get('first')).toStrictEqual({
      acceptance: accepted,
    });
    expect(projectPersistentHistory(active, [stored]).get('first')).toStrictEqual({
      acceptance: accepted,
    });
  });

  it('does not use an invalid snapshot boundary or overlapping active and terminal identities', () => {
    for (const lastSeq of [NaN, Infinity, 2.5, 2 ** 53]) {
      expect(projectPersistentHistory({ ...active, lastSeq }, [row(accepted)]).size).toBe(0);
    }
    expect(projectPersistentHistory({ ...done, activeTurnId: 'first' }, [row(accepted)]).size).toBe(
      0,
    );
  });

  it('does not assign one task sequence number to two visible turns', () => {
    const collision = row({ ...accepted, turnId: 'next', seq: 9 });
    expect(
      projectPersistentHistory({ ...done, activeTurnId: 'next' }, [
        row(accepted),
        row(terminal),
        collision,
      ]).size,
    ).toBe(0);
  });

  it('rejects ambiguous, inverted or inconsistent history for the affected turn only', () => {
    const cut = { ...done, activeTurnId: 'next', lastSeq: 12 };
    const next = { ...accepted, seq: 12, turnId: 'next' };
    const a = row(accepted),
      t = row(terminal);
    for (const bad of [
      [t, a],
      [a, row({ ...terminal, seq: 1 })],
      [a, row({ ...terminal, seq: 2 })],
      [a, row({ ...accepted, seq: 3 }), t],
      [a, row({ ...accepted, startedAtMs: 5 }), t],
      [a, t, row({ ...terminal, seq: 10 })],
      [a, row({ ...terminal, state: 'failed' })],
      [a, { ...t, payload_json: '{' }],
      [a, { ...t, seq: 8 }],
      [a, { ...t, type: accepted.type }],
      [a, { ...t, payload_json: JSON.stringify({ ...terminal, taskId: 'other' }) }],
      [a, { ...t, payload_json: JSON.stringify({ ...terminal, turnId: 'other' }) }],
      [row({ ...accepted, deadlineAtMs: 1 }), t],
    ]) {
      expect([...projectPersistentHistory(cut, [...bad, row(next)])]).toStrictEqual([
        ['next', { acceptance: next }],
      ]);
    }
  });

  it('selects only visible turns, without a 4096-event tail cutoff or a command requirement', () => {
    function* rows() {
      yield row(accepted);
      yield row(terminal);
      for (let index = 0; index < 4100; index++) {
        const turnId = 'old-' + index;
        yield row({ ...accepted, turnId, seq: 10 + 2 * index });
        yield row({ ...terminal, turnId, seq: 11 + 2 * index });
      }
      yield row({ ...accepted, taskId: 'other', turnId: 'next', seq: 8210 });
      yield row({ ...accepted, turnId: 'next', seq: 8211 });
    }
    const cut = { ...done, lastSeq: 8211, activeTurnId: 'next' };
    const history = projectPersistentHistory(cut, rows());
    expect([...history.keys()]).toEqual(['first', 'next']);
    expect(history.get('first')?.terminal?.seq).toBe(9);
    expect(history.get('next')?.acceptance.seq).toBe(8211);
    const all = new Map<string, 'completed'>(done.terminalStates);
    for (let index = 0; index < 4100; index++) all.set('old-' + index, 'completed');
    const full = projectPersistentHistory({ ...cut, terminalStates: all }, rows());
    expect(full.size).toBe(4102);
    expect(full.get('first')).toEqual(history.get('first'));
    expect(full.get('next')).toEqual(history.get('next'));
  });
});
