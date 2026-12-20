import { useEffect, useState } from 'react';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';

const EMPTY: readonly PersistentHistoryEntry[] = [];

export function usePersistentHistoryEntries(taskId: string, refresh: unknown, enabled = true) {
  const [saved, setSaved] = useState<{ taskId: string; entries: PersistentHistoryEntry[] }>();
  useEffect(() => {
    const read = window.sprintCoder?.turns?.readPersistentHistory;
    if (!enabled || !read) return;
    let current = true;
    void read(taskId).then(
      (entries) => {
        if (current) setSaved({ taskId, entries });
      },
      () => {
        if (current) setSaved({ taskId, entries: [] });
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, refresh, enabled]);

  return enabled && saved?.taskId === taskId ? saved.entries : EMPTY;
}
