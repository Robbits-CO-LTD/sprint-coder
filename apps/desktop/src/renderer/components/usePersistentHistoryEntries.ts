import { useEffect, useState } from 'react';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';

const EMPTY: readonly PersistentHistoryEntry[] = [];

export function usePersistentHistoryEntries(taskId: string, refresh: unknown, enabled = true) {
  return usePersistentHistoryRead(taskId, refresh, enabled).entries;
}

export function usePersistentHistoryRead(taskId: string, refresh: unknown, enabled: boolean) {
  const [saved, setSaved] = useState<{
    taskId: string;
    refresh: unknown;
    entries: PersistentHistoryEntry[];
  }>();
  const read =
    typeof window === 'undefined' ? undefined : window.sprintCoder?.turns?.readPersistentHistory;
  useEffect(() => {
    if (!enabled || !read) return;
    let current = true;
    void read(taskId).then(
      (entries) => {
        if (current) setSaved({ taskId, refresh, entries });
      },
      () => {
        if (current) setSaved({ taskId, refresh, entries: [] });
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, refresh, enabled, read]);

  const current = enabled && saved?.taskId === taskId;
  return {
    entries: current ? saved.entries : EMPTY,
    pending: enabled && !!read && (!current || saved.refresh !== refresh),
  };
}
