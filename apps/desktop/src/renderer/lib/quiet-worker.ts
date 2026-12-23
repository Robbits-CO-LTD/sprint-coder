import type { TeamDetail, WorkerSummary } from '../types/sprint-coder';

/** Whole minutes of silence as the notices say them; a notice never says zero. */
export function quietMinutes(sinceMs: number, now: number): number {
  return Math.max(1, Math.floor((now - sinceMs) / 60_000));
}

/** The Worker whose live CLI has been silent the longest, or null while every Worker responds. */
export function quietWorker(
  team: TeamDetail | null | undefined,
): (WorkerSummary & { quietSinceMs: number }) | null {
  let longest: (WorkerSummary & { quietSinceMs: number }) | null = null;
  for (const worker of team?.workers ?? []) {
    const { quietSinceMs } = worker;
    if (quietSinceMs !== undefined && (longest === null || quietSinceMs < longest.quietSinceMs))
      longest = { ...worker, quietSinceMs };
  }
  return longest;
}

// The notices' words, in one place: the conversation, the Team views and the live stage say the
// same thing about the same silence.

/** これだけ黙った担当には、同じ知らせの中で「動きがありません」と書き、止めるボタンを添える。 */
export const STALLED_MINUTES = 30;

export function isStalled(minutes: number): boolean {
  return minutes >= STALLED_MINUTES;
}

/** The part every notice begins with. */
export function quietSinceText(minutes: number): string {
  return isStalled(minutes)
    ? `${minutes}分間、動きがありません。`
    : `${minutes}分間、新しい反応がありません。`;
}

/** The Leader's own Turn has been silent. */
export function quietTurnText(minutes: number): string {
  return `${quietSinceText(minutes)}待つことも、停止することもできます。`;
}

/** On the silent Worker's own card. */
export function quietWorkerText(minutes: number): string {
  return `${quietSinceText(minutes)}待つことも、解雇して止めることもできます。`;
}

/** About a silent Worker, said away from its card. `stopHere`: 止めるボタンを同じ知らせに添える時。 */
export function quietWorkerElsewhereText(role: string, minutes: number, stopHere = false): string {
  return `Worker「${role}」から${quietSinceText(minutes)}待つことも、${stopHere ? '解雇して' : 'Team画面で'}止めることもできます。`;
}

export const QUIET_TURN_ANNOUNCEMENT =
  '新しい反応がしばらくありません。待つことも、停止することもできます。';
export const QUIET_WORKER_ANNOUNCEMENT =
  'Workerから新しい反応がしばらくありません。待つことも、Team画面で止めることもできます。';
