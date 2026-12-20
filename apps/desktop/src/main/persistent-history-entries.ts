import { persistentHistoryEntrySchema, type PersistentHistoryEntry } from '@sprint-coder/contracts';
import type { readPersistentTurnHistory } from './read-persistent-turn-history';

// The history map is populated in acceptance sequence order by projectPersistentHistory.
export function persistentHistoryEntries(
  taskId: string,
  { lastSeq, activeTurnId, history }: ReturnType<typeof readPersistentTurnHistory>,
): PersistentHistoryEntry[] {
  const entries: PersistentHistoryEntry[] = [];
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 1) return entries;
  for (const [turnId, value] of history) {
    const entry = persistentHistoryEntrySchema.safeParse(value).data;
    if (
      !entry ||
      entry.acceptance.taskId !== taskId ||
      entry.acceptance.turnId !== turnId ||
      (entry.terminal === undefined) !== (activeTurnId === turnId) ||
      (entry.terminal?.seq ?? entry.acceptance.seq) > lastSeq
    )
      continue;
    entries.push(entry);
  }
  return entries;
}
