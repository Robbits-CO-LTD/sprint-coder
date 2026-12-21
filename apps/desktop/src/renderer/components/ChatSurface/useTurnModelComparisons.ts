import { useEffect, useState } from 'react';
import type { TurnModelComparisonView } from '@sprint-coder/contracts';

const EMPTY = new Map<string, TurnModelComparisonView>();

// The task's current model selection is never evidence about an earlier answer.
export function useTurnModelComparisons(
  taskId: string,
  lastAnswerId: string | null,
  lastAnswerConfirmed: boolean,
) {
  const [saved, setSaved] = useState<{
    taskId: string;
    byAnswer: Map<string, TurnModelComparisonView>;
  }>();
  useEffect(() => {
    const read = window.sprintCoder?.turns?.listModelComparisons;
    if (!read || lastAnswerId === null) return;
    let current = true;
    void read(taskId).then(
      (entries) => {
        if (!current) return;
        const byAnswer = new Map<string, TurnModelComparisonView>();
        const seenTurns = new Set<string>();
        for (const entry of entries) {
          if (
            entry.taskId !== taskId ||
            byAnswer.has(entry.messageId) ||
            seenTurns.has(entry.turnId)
          ) {
            setSaved({ taskId, byAnswer: EMPTY });
            return;
          }
          byAnswer.set(entry.messageId, entry);
          seenTurns.add(entry.turnId);
        }
        setSaved({ taskId, byAnswer });
      },
      () => {
        if (current) setSaved({ taskId, byAnswer: EMPTY });
      },
    );
    return () => {
      current = false;
    };
  }, [taskId, lastAnswerId, lastAnswerConfirmed]);
  return saved?.taskId === taskId && lastAnswerId !== null ? saved.byAnswer : EMPTY;
}
