import { useEffect, useState } from 'react';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import { useAppStore, type TurnRuntimeState } from '../store/appStore';
import { readPersistentTurn } from '../store/read-persistent-turn';

export function usePersistentRunEvidence(taskId: string, turn: TurnRuntimeState, now: number) {
  const { turnId, status, stage } = turn;
  const recorded = useAppStore((state) => state.persistentTurnByTask[taskId] === turnId);
  const lastSeq = useAppStore((state) => state.lastSeqByTask[taskId] ?? 0);
  const [saved, setSaved] = useState<{
    taskId: string;
    turnId: string;
    entry: PersistentHistoryEntry | undefined;
  }>();
  useEffect(() => {
    const read = window.sprintCoder?.turns?.readPersistentHistory;
    if (!read) return;
    let current = true;
    void read(taskId).then(
      (entries) => {
        if (!current) return;
        const matches = entries.filter(
          ({ acceptance }) => acceptance.taskId === taskId && acceptance.turnId === turnId,
        );
        setSaved({ taskId, turnId, entry: matches.length === 1 ? matches[0] : undefined });
      },
      () => {
        if (current) setSaved({ taskId, turnId, entry: undefined });
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, turnId, status, recorded]);

  if (saved?.taskId !== taskId || saved.turnId !== turnId) return undefined;
  const state = status === 'running' && stage === 'waiting_approval' ? 'waiting_approval' : status;
  return readPersistentTurn({ taskId, turnId, state, lastSeq }, saved.entry, now);
}
