import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import { useAppStore, type TurnRuntimeState } from '../store/appStore';
import { readPersistentTurn } from '../store/read-persistent-turn';
import { usePersistentHistoryEntries } from './usePersistentHistoryEntries';

export function usePersistentRunEvidence(
  taskId: string,
  turn: TurnRuntimeState,
  now: number,
  suppliedEntries?: readonly PersistentHistoryEntry[],
) {
  const { turnId, status, stage } = turn;
  const recorded = useAppStore((state) => state.persistentTurnByTask[taskId] === turnId);
  const lastSeq = useAppStore((state) => state.lastSeqByTask[taskId] ?? 0);
  const standaloneEntries = usePersistentHistoryEntries(
    taskId,
    JSON.stringify([turnId, status, recorded]),
    suppliedEntries === undefined,
  );
  const entries = suppliedEntries ?? standaloneEntries;
  const matches = entries.filter(
    ({ acceptance }) => acceptance.taskId === taskId && acceptance.turnId === turnId,
  );
  const state = status === 'running' && stage === 'waiting_approval' ? 'waiting_approval' : status;
  return readPersistentTurn(
    { taskId, turnId, state, lastSeq },
    matches.length === 1 ? matches[0] : undefined,
    now,
  );
}
