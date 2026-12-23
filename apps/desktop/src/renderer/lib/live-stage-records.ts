import { workerCompletionSchema } from '@sprint-coder/contracts';
import type {
  TeamDetail,
  TeamExecutionSummary,
  TeamMessageSummary,
  WorkerSummary,
} from '../types/sprint-coder';
import { executionWorkPhase, isTerminalExecutionState } from './team-execution-display';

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

/** How the job at the head of a line of blocked jobs ended. */
export type BlockedBy = 'failed' | 'canceled';

/**
 * The planned jobs that cannot begin as their plan stands, each with how the job that holds it up
 * ended. Main begins a planned job only once every job it waits for has completed, so one that
 * waits for a job that failed or was canceled does not begin, and neither does what waits behind
 * it. Only a job that has not begun counts, and only where the plan itself says what it waits for:
 * the steps a graph names, or the order of a sequence. A job parked for a resume is not one of
 * these: a person can move it on.
 */
export function blockedExecutions(
  team: TeamDetail | null,
  executions: readonly TeamExecutionSummary[],
): Map<string, BlockedBy> {
  const blocked = new Map<string, BlockedBy>();
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const notBegun = (execution: TeamExecutionSummary | undefined) =>
    execution !== undefined &&
    (execution.state === 'assigned' || execution.state === 'queued') &&
    executionWorkPhase(execution) === null;
  // A job its stopped Worker never closed is over as well, whatever its row still says: nobody
  // is left to complete it, so what waits for it is told the same as behind a canceled one.
  const stoppedWorkers = new Set(
    team?.workers.flatMap(({ id, state }) => (state === 'stopped' ? [id] : [])),
  );
  const endOf = (executionId: string | undefined): BlockedBy | null => {
    const execution = executionId === undefined ? undefined : byId.get(executionId);
    const state = execution?.state;
    if (state === 'failed' || state === 'canceled') return state;
    if (
      execution !== undefined &&
      state !== 'completed' &&
      state !== 'waiting_resume' &&
      stoppedWorkers.has(execution.assigneeAgentId)
    )
      return 'canceled';
    return (executionId === undefined ? undefined : blocked.get(executionId)) ?? null;
  };
  // Main tells which recorded dependency can no longer be met, through every job in between.
  for (const execution of executions) {
    const by = execution.dependsOn?.find(({ state }) => state === 'blocked')?.endedAs;
    if (by !== undefined && notBegun(execution)) blocked.set(execution.id, by);
  }
  for (const mission of team?.missions ?? []) {
    // A plan has at most a dozen steps: go over them until no more are found.
    for (let found = -1; found !== blocked.size;) {
      found = blocked.size;
      for (const step of mission.steps) {
        if (blocked.has(step.executionId) || !notBegun(byId.get(step.executionId))) continue;
        const before =
          mission.mode === 'sequential'
            ? [mission.steps.find(({ ordinal }) => ordinal === step.ordinal - 1)?.executionId]
            : (step.graph?.dependsOn ?? []).map(
                (key) => mission.steps.find((item) => item.graph?.key === key)?.executionId,
              );
        const by = before.map(endOf).find((end) => end !== null);
        if (by != null) blocked.set(step.executionId, by);
      }
    }
  }
  return blocked;
}

/**
 * The jobs the stage beginning at `start` covers: handed over since, ended since, or still going on.
 * One that cannot begin (`blocked`, told from all the records) does not go on: it belongs to the
 * request it was handed over for, and stays off the next one. Null covers everything.
 */
export function executionsOnStage(
  executions: readonly TeamExecutionSummary[],
  start: number | null,
  agents: readonly WorkerSummary[],
  blocked: { has(id: string): boolean },
): TeamExecutionSummary[] {
  if (start === null) return [...executions];
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  return executions.filter((execution) => {
    const assigned = epoch(execution.assignedAt);
    if (assigned !== null && assigned >= start) return true;
    if (blocked.has(execution.id)) return false;
    if (isTerminalExecutionState(execution.state))
      return (epoch(execution.completedAt) ?? 0) > start;
    // An execution its stopped Worker never closed is over, whatever its row still says.
    const worker = agentById.get(execution.assigneeAgentId);
    return worker?.state !== 'stopped' || (epoch(worker.lifecycle?.stoppedAt) ?? 0) > start;
  });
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
