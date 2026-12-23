import type { TeamExecutionLimit, TeamLimitAmounts, TeamLimits } from '@sprint-coder/contracts';
import type { TeamDetail, TeamExecutionSummary } from '../types/sprint-coder';

// 上限の画面の試験で使う、見本の Team。

export const amounts = (tokens: number, toolCalls: number, costCents = 0): TeamLimitAmounts => ({
  tokens,
  toolCalls,
  costCents,
});
export const WORK_LIMIT = amounts(20_000_000, 2_000, 5_000);
export const TEAM_LIMIT = amounts(200_000_000, 20_000, 20_000);

type Stopped = NonNullable<TeamExecutionLimit['stopped']>;

export function stoppedAt(overrides: Partial<Stopped> = {}): Stopped {
  return {
    scope: 'work',
    kind: 'tokens',
    raiseTo: amounts(40_000_000, 2_000, 5_000),
    blockedReason: null,
    ...overrides,
  };
}

export function executionLimit(overrides: Partial<TeamExecutionLimit> = {}): TeamExecutionLimit {
  return {
    used: amounts(20_180_000, 1_204),
    limit: WORK_LIMIT,
    incomplete: false,
    stopped: null,
    ...overrides,
  };
}

export function limitExecution(
  overrides: Partial<TeamExecutionSummary> = {},
): TeamExecutionSummary {
  return {
    id: 'exec-1',
    teamId: 'team-1',
    assigneeAgentId: 'worker-1',
    createdByAgentId: 'leader-1',
    accessMode: 'workspace-write',
    state: 'waiting_resume',
    instructionPreview: '当たり判定を作る',
    instructionRevision: 1,
    queueOrdinal: null,
    queueReason: null,
    connectionId: 'builtin:codex-cli',
    requestedModel: null,
    attemptStartReason: 'initial',
    lastProgressAt: null,
    terminalReason: 'limit_work_tokens',
    missionId: null,
    missionStepOrdinal: null,
    missionStepCount: null,
    worktree: null,
    isolation: null,
    assignedAt: '2026-12-23T01:00:00.000Z',
    queuedAt: null,
    startedAt: '2026-12-23T01:00:05.000Z',
    completedAt: null,
    updatedAt: '2026-12-23T01:00:05.000Z',
    limit: executionLimit({ stopped: stoppedAt() }),
    ...overrides,
  };
}

export function teamLimits(overrides: Partial<TeamLimits> = {}): TeamLimits {
  return {
    rule: 2,
    bounded: true,
    used: amounts(61_240_000, 5_312),
    limit: TEAM_LIMIT,
    workLimit: WORK_LIMIT,
    incomplete: false,
    reached: null,
    stoppedExecutions: 0,
    switchTo: null,
    ...overrides,
  };
}

export const LEGACY_LIMITS = teamLimits({
  rule: 1,
  used: amounts(1_240_000, 90),
  limit: amounts(6_250_000, 1_250, 125_000),
  workLimit: amounts(200_000, 50, 5_000),
  reached: { kinds: [], raiseTo: null, waitingExecutions: 1 },
  switchTo: {
    limit: TEAM_LIMIT,
    workLimit: WORK_LIMIT,
    currentTimeMs: 375 * 60_000,
    currentWorkTimeMs: 15 * 60_000,
  },
});

export function limitTeam(
  executions: TeamExecutionSummary[],
  limits: TeamLimits | null = teamLimits(),
  budgetMode: 'bounded' | 'unlimited' = 'bounded',
): TeamDetail {
  return {
    team: {
      id: 'team-1',
      taskId: 'task-1',
      state: 'active',
      leaderAgentId: 'leader-1',
      revision: 7,
      policy: {
        maxAgentDepth: 4,
        maxConcurrentExecutions: 50,
        allowWorkerDirectMessages: true,
        budgetMode,
      },
    },
    workers: [{ id: 'worker-1', role: '当たり判定', kind: 'worker' }],
    messages: [],
    executions,
    missions: [],
    activities: [],
    budgets: [],
    ...(limits === null ? {} : { limits }),
  } as unknown as TeamDetail;
}
