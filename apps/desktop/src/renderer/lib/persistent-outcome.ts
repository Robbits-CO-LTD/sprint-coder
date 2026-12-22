import type { PersistentHistoryEntry, PersistentStopOutcome } from '@sprint-coder/contracts';

// How a persistent-mode Turn ended, as far as its history can be trusted. The conversation and the
// live stage read it here, so they never say different things about the same Turn.

export type PersistentEndOutcome = PersistentStopOutcome | 'deadline_reached';

/** The words for a persistent-mode Turn that ended at its deadline. */
export const PERSISTENT_DEADLINE_TEXT = '持続モード · 期限に到達';

/**
 * The Turns of a Task whose persistent history says how they ended, by Turn id.
 *
 * An entry counts only when its end is within the events the Renderer has seen, when the Turn has
 * one entry only, and when it does not contradict the Turn's recorded outcome. A deadline counts
 * only for a Turn that was given one and is known to have failed.
 */
export function trustedPersistentOutcomes(
  history: readonly PersistentHistoryEntry[],
  taskId: string,
  lastEvidenceSeq: number,
  turnOutcomes: ReadonlyMap<string, string> | undefined,
  turnFailures: Readonly<Record<string, unknown>> | undefined,
): Map<string, PersistentEndOutcome> {
  const trusted = new Map<string, PersistentEndOutcome>();
  const seen = new Set<string>();
  for (const { acceptance, terminal } of history) {
    const { turnId } = acceptance;
    if (acceptance.taskId !== taskId || !terminal || terminal.seq > lastEvidenceSeq) continue;
    if (seen.has(turnId)) {
      trusted.delete(turnId);
      continue;
    }
    seen.add(turnId);
    const recorded = turnOutcomes?.get(turnId);
    if (recorded !== undefined && recorded !== terminal.state) continue;
    if (terminal.state === 'canceled' && terminal.stopOutcome)
      trusted.set(turnId, terminal.stopOutcome);
    if (
      terminal.state === 'failed' &&
      terminal.deadlineReached &&
      acceptance.deadlineAtMs !== undefined &&
      (recorded === 'failed' || Object.hasOwn(turnFailures ?? {}, turnId))
    )
      trusted.set(turnId, 'deadline_reached');
  }
  return trusted;
}
