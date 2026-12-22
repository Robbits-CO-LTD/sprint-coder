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

/** The part every notice begins with. */
export function quietSinceText(minutes: number): string {
  return `${minutes}分間、新しい反応がありません。`;
}

/** The Leader's own Turn has been silent. */
export function quietTurnText(minutes: number): string {
  return `${quietSinceText(minutes)}待つことも、停止することもできます。`;
}

/** On the silent Worker's own card. */
export function quietWorkerText(minutes: number): string {
  return `${quietSinceText(minutes)}待つことも、解雇して止めることもできます。`;
}

/** About a silent Worker, said away from its card. */
export function quietWorkerElsewhereText(role: string, minutes: number): string {
  return `Worker「${role}」から${quietSinceText(minutes)}待つことも、Team画面で止めることもできます。`;
}

export const QUIET_TURN_ANNOUNCEMENT =
  '新しい反応がしばらくありません。待つことも、停止することもできます。';
export const QUIET_WORKER_ANNOUNCEMENT =
  'Workerから新しい反応がしばらくありません。待つことも、Team画面で止めることもできます。';
