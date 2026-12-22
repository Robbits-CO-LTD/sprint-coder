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
