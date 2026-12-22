import { workerCompletionSchema } from '@sprint-coder/contracts';
import type {
  TeamDetail,
  TeamExecutionSummary,
  TeamMessageSummary,
  WorkerSummary,
} from '../types/sprint-coder';
import { isTerminalExecutionState } from './team-execution-display';

// How the live stage reads the Team's records, shared by its lanes and its graph so that the two
// cannot disagree about the same record.

/** One request the Leader sent a Worker directly, and the answer to it if there is one. */
export type DirectWork = {
  request: TeamMessageSummary;
  answer: { message: TeamMessageSummary; status: 'succeeded' | 'failed' | 'partial' } | null;
};

/**
 * What the Leader asked each Worker directly, oldest first, with the answer to each. Neither has an
 * execution. Such a message from the Leader is always a request (Main lets it send no other), and
 * one to the Leader is an answer when it is a whole completion, the rule Main itself reads it by:
 * anything else a Worker writes is just a message.
 *
 * Only what the stage beginning at `start` covers: asked or answered since, or still being worked
 * on. Null covers everything.
 */
export function directWork(
  team: TeamDetail | null,
  start: number | null,
): Map<string, DirectWork[]> {
  const found = new Map<string, DirectWork[]>();
  if (team === null) return found;
  const { leaderAgentId } = team.team;
  const loose = uniqueById(team.messages)
    .filter(({ executionId }) => executionId === null)
    .sort((a, b) => a.seq - b.seq);
  for (const message of loose) {
    if (message.sourceAgentId === leaderAgentId) {
      const own = found.get(message.targetAgentId);
      if (own === undefined) found.set(message.targetAgentId, [{ request: message, answer: null }]);
      else own.push({ request: message, answer: null });
    } else if (message.targetAgentId === leaderAgentId) {
      const open = found.get(message.sourceAgentId)?.at(-1);
      if (open === undefined || open.answer !== null) continue;
      const status = completionStatus(message.content);
      if (status !== null) open.answer = { message, status };
    }
  }
  const busy = new Set(team.workers.flatMap(({ id, state }) => (state === 'busy' ? [id] : [])));
  const inWindow = (at: number | null) => start === null || (at !== null && at >= start);
  for (const [workerId, items] of found) {
    const kept = items.filter(
      ({ request, answer }, index) =>
        inWindow(epoch(request.createdAt)) ||
        (answer === null
          ? index === items.length - 1 && busy.has(workerId)
          : inWindow(epoch(answer.message.createdAt))),
    );
    if (kept.length === 0) found.delete(workerId);
    else found.set(workerId, kept);
  }
  return found;
}

/**
 * The direct request that says how a Worker stands now: its last one, unless a job was handed to it
 * since or is unfinished (Main asks nothing of a Worker that has an unfinished job).
 */
export function currentDirectWork(
  direct: readonly DirectWork[] | undefined,
  executions: readonly TeamExecutionSummary[],
): DirectWork | null {
  const last = direct?.at(-1);
  if (last === undefined) return null;
  const asked = epoch(last.request.createdAt);
  const jobSince = executions.some((execution) => {
    if (!isTerminalExecutionState(execution.state)) return true;
    const assigned = epoch(execution.assignedAt);
    return asked !== null && assigned !== null && assigned > asked;
  });
  return jobSince ? null : last;
}

/**
 * How a Worker stands on a direct request. The answer speaks for it: Main keeps only done or failed
 * for the Worker itself, and records an answer that did part of the work as failed.
 */
export function directWorkStatus(
  { answer }: DirectWork,
  state: WorkerSummary['state'],
): 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' {
  if (state === 'busy') return 'running';
  if (answer !== null) return answer.status === 'failed' ? 'failed' : 'completed';
  if (state === 'done') return 'completed';
  return state === 'failed' || state === 'stopped' ? state : 'waiting';
}

function completionStatus(content: string): 'succeeded' | 'failed' | 'partial' | null {
  try {
    const parsed = workerCompletionSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data.status : null;
  } catch {
    return null;
  }
}

export function epoch(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const at = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** Keeps the last of each id, in first-seen order. */
export function uniqueById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}
