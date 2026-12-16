import { expect, it } from 'vitest';
import { projectPersistentHistory } from './persistent-turn-history';
import { persistentHistoryEntries } from './persistent-history-entries';

const acceptance = {
  type: 'turn.codex_persistent_accepted',
  taskId: 'A',
  turnId: 'T',
  seq: 1,
} as const;
const terminal = { state: 'completed', seq: 3 } as const;

it('emits compact entries in acceptance order for all 4103 visible turns and sparse anchors', () => {
  function* rows() {
    for (let i = 1; i <= 4103; i++) {
      const turnId = 'T' + i;
      const seq = i * 3 - 2;
      const events = [
        { ...acceptance, turnId, seq },
        ...(i === 4103
          ? []
          : [
              {
                type: 'turn.completed',
                taskId: 'A',
                turnId,
                seq: seq + 2,
                state: 'completed',
                diff: [],
              },
            ]),
      ];
      for (const event of events)
        yield {
          task_id: 'A',
          turn_id: turnId,
          seq: event.seq,
          type: event.type,
          payload_json: JSON.stringify(event),
        };
    }
  }
  const activeTurnId = 'T4103',
    lastSeq = 12307;
  const ids = Array.from({ length: 4102 }, (_, i) => 'T' + (i + 1));
  for (const visible of [ids, ['T1', 'T2051', 'T4102']]) {
    const terminalStates = new Map(visible.map((id) => [id, 'completed'] as const));
    const history = projectPersistentHistory(
      { taskId: 'A', lastSeq, activeTurnId, terminalStates },
      rows(),
    );
    const entries = persistentHistoryEntries('A', { activeTurnId, lastSeq, history });
    expect(entries.map((x) => x.acceptance.turnId)).toEqual([...visible, activeTurnId]);
    expect(entries[0]).toStrictEqual({ acceptance: { ...acceptance, turnId: 'T1' }, terminal });
    expect(entries.at(-1)).toStrictEqual({
      acceptance: { ...acceptance, turnId: activeTurnId, seq: lastSeq },
    });
  }
});

it('drops foreign, miskeyed, stale and out-of-cut records without exposing extra fields', () => {
  const cut = { lastSeq: 3, activeTurnId: null };
  for (const entry of [
    { acceptance },
    { acceptance: { ...acceptance, taskId: 'B' }, terminal },
    { acceptance: { ...acceptance, turnId: 'other' }, terminal },
    { acceptance, terminal: { ...terminal, seq: 4 } },
    { acceptance, terminal: { ...terminal, seq: 1 } },
  ]) {
    expect(persistentHistoryEntries('A', { ...cut, history: new Map([['T', entry]]) })).toEqual([]);
  }
  expect(
    persistentHistoryEntries('A', {
      ...cut,
      activeTurnId: 'T',
      history: new Map([['T', { acceptance, terminal }]]),
    }),
  ).toEqual([]);
});
