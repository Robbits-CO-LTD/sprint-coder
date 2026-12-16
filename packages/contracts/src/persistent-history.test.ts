import { expect, it } from 'vitest';
import { persistentHistoryEntrySchema, turnEventSchema, turnSnapshotSchema } from './index';

const acceptance = { type: 'turn.codex_persistent_accepted', taskId: 'A', turnId: 'T', seq: 3 };
const terminal = { state: 'completed', seq: 7 };

it('uses the live acceptance codec for history without adding a wire event or snapshot field', () => {
  for (const fields of [
    {},
    { startedAtMs: 20 },
    { deadlineAtMs: 600 },
    { startedAtMs: 20, deadlineAtMs: 600 },
  ]) {
    const event = { ...acceptance, ...fields };
    const entry = { acceptance: event, terminal };
    expect(persistentHistoryEntrySchema.parse(entry)).toStrictEqual(entry);
    expect(persistentHistoryEntrySchema.parse({ acceptance: event }).acceptance).toStrictEqual(
      turnEventSchema.parse(event),
    );
    expect(turnEventSchema.safeParse(entry).success).toBe(false);
  }
  const plain = {
    lastSeq: 7,
    activeTurn: null,
    queued: [],
    contextUsage: { usedTokens: 0, hardCapTokens: 1, fragments: [] },
  };
  expect(turnSnapshotSchema.safeParse(plain).success).toBe(true);
  expect(
    turnSnapshotSchema.safeParse({ ...plain, persistentHistory: [{ acceptance, terminal }] })
      .success,
  ).toBe(false);
});

it('rejects inconsistent times, extra data and unsupported terminal claims', () => {
  for (const fields of [
    { startedAtMs: undefined },
    { startedAtMs: 2, deadlineAtMs: 1 },
    { deadlineAtMs: 0 },
    { taskId: '' },
    { raw: 'data' },
    { type: 'turn.tools_disabled' },
  ]) {
    expect(
      persistentHistoryEntrySchema.safeParse({ acceptance: { ...acceptance, ...fields } }).success,
    ).toBe(false);
  }
  for (const fields of [
    { seq: 3 },
    { seq: 1 },
    { seq: 4.5 },
    { state: 'stop_confirmed' },
    { state: 'deadline_reached' },
    { message: 'text' },
    { diff: [] },
  ]) {
    expect(
      persistentHistoryEntrySchema.safeParse({ acceptance, terminal: { ...terminal, ...fields } })
        .success,
    ).toBe(false);
  }
  expect(persistentHistoryEntrySchema.safeParse({ acceptance, terminal: undefined }).success).toBe(
    false,
  );
  expect(persistentHistoryEntrySchema.safeParse({ acceptance, requestId: 'private' }).success).toBe(
    false,
  );
});
