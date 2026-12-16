import { describe, expect, it } from 'vitest';
import { turnEventSchema } from './index';

const event = { type: 'turn.codex_persistent_accepted', taskId: 'task', turnId: 'turn', seq: 2 };

describe('Codex CLI persistent acceptance', () => {
  it.each([{}, { startedAtMs: 20 }, { deadlineAtMs: 620 }, { startedAtMs: 20, deadlineAtMs: 620 }])(
    'retains only the known clocks %j',
    (fields) => {
      const raw = { ...event, ...fields };
      expect(turnEventSchema.parse(raw)).toStrictEqual(raw);
    },
  );

  it('rejects invalid identities, unknown fields and impossible times', () => {
    for (const key of ['startedAtMs', 'deadlineAtMs', 'seq']) {
      for (const invalid of [undefined, null, -1, 0, 0.5, '1', 2 ** 53, NaN, Infinity]) {
        expect(turnEventSchema.safeParse({ ...event, [key]: invalid }).success).toBe(false);
      }
    }
    for (const fields of [
      { taskId: '' },
      { turnId: '' },
      { runtime: 'provider' },
      { type: 'persistent_accepted' },
      { startedAtMs: 20, deadlineAtMs: 20 },
      { startedAtMs: 20, deadlineAtMs: 19 },
    ])
      expect(turnEventSchema.safeParse({ ...event, ...fields }).success).toBe(false);
  });

  it('reads legacy events without manufacturing an acceptance', () => {
    const old = { ...event, type: 'turn.tools_disabled' };
    expect(turnEventSchema.parse(old)).toStrictEqual(old);
  });
});
