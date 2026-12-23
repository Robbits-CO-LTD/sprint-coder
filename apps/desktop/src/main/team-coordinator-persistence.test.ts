import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  teamDeliveryId,
  DEFAULT_TEAM_BUDGET_LIMITS,
  effectiveBudgetCap,
  newTeamBudget,
  type BudgetKind,
} from '@sprint-coder/domain';
import { electronTestExecutablePath } from './electron-test-runtime';
import { SqlitePersistenceClient, TeamConflictError } from './persistence';
import { reserveTeamExecutionBudget } from './team-execution-budget';

const cleanup: string[] = [];
const runsWithElectronAbi = process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1';

afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createPersistence(): { persistence: SqlitePersistenceClient; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-team-coordinator-'));
  cleanup.push(directory);
  const path = join(directory, 'test.sqlite3');
  return { persistence: new SqlitePersistenceClient(path), path };
}

/** A default Team's cap: 50 concurrent Workers, under the default app-wide limit of 50. */
const teamCap = (kind: BudgetKind): number =>
  effectiveBudgetCap({
    scope: 'team',
    kind,
    storedCap: DEFAULT_TEAM_BUDGET_LIMITS.team[kind],
    teamConcurrency: 50,
    appConcurrency: 50,
  });

/** 数え方が変わる前に作られた Team にする。 */
function useLegacyBudget(path: string, teamId: string): void {
  const db = new Database(path);
  db.prepare('UPDATE teams SET budget_json = ? WHERE id = ?').run(
    JSON.stringify(DEFAULT_TEAM_BUDGET_LIMITS),
    teamId,
  );
  db.close();
}

const emptyCeiling = {
  entries: [],
  maxWorkerDepth: 0,
  maxConcurrentWorkers: 0,
} as const;

function buildActiveTeam(
  persistence: SqlitePersistenceClient,
  options: { writeCapable?: boolean } = {},
): {
  taskId: string;
  teamId: string;
  leaderId: string;
  workerId: string;
} {
  const task = persistence.createTask('Coordinator task');
  const team = persistence.promoteTaskToTeam(task.id);
  const leader = persistence.getTaskLeader(task.id);
  persistence.transitionTeamState(team.id, 'forming');
  const worker = persistence.registerTeamWorker({
    teamId: team.id,
    role: 'implementer',
    objective: 'Implement the bounded slice.',
    parentCapabilityCeiling: emptyCeiling,
    contextInheritancePolicy: 'summary',
    ...(options.writeCapable === undefined ? {} : { writeCapable: options.writeCapable }),
  });
  persistence.transitionTeamState(team.id, 'active');
  return { taskId: task.id, teamId: team.id, leaderId: leader.id, workerId: worker.id };
}

function statusFor(
  persistence: SqlitePersistenceClient,
  teamId: string,
  scope: 'global' | 'team' | 'worker',
  kind: 'costCents' | 'tokens' | 'timeMs' | 'toolCalls' | 'spawnSlots',
): { cap: number; committed: number; reserved: number } {
  const entry = persistence
    .getTeamBudgetStatus(teamId)
    .find((status) => status.scope === scope && status.kind === kind);
  if (entry === undefined) throw new Error(`missing status ${scope}/${kind}`);
  return { cap: entry.cap, committed: entry.committed, reserved: entry.reserved };
}

if (runsWithElectronAbi)
  describe('team coordinator persistence', () => {
    it('promotes with a structured team/worker budget and backfills legacy teams', () => {
      const { persistence, path } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      expect(persistence.getTeam(teamId).budget).toEqual(newTeamBudget());
      useLegacyBudget(path, teamId);
      // The stored budget was sized for 8 Workers; a default Team runs 50 (Settings > Team).
      expect(statusFor(persistence, teamId, 'team', 'costCents').cap).toBe(teamCap('costCents'));
      expect(teamCap('costCents')).toBe((DEFAULT_TEAM_BUDGET_LIMITS.team.costCents * 50) / 8);
      expect(statusFor(persistence, teamId, 'worker', 'costCents').cap).toBe(
        DEFAULT_TEAM_BUDGET_LIMITS.worker.costCents,
      );
      expect(statusFor(persistence, teamId, 'global', 'spawnSlots').cap).toBe(50);
      persistence.close();
    });

    it('reserves budget, allows the exact cap, and rejects an over-cap entry', () => {
      const { persistence, path } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);
      const cap = teamCap('costCents');

      const reserved = persistence.reserveTeamBudget({
        teamId,
        entries: [{ scope: 'team', kind: 'costCents', amount: cap }],
        purpose: 'exact cap',
        now: '2026-07-23T00:00:00.000Z',
      });
      expect(reserved).toHaveLength(1);
      expect(reserved[0]).toMatchObject({
        scope: 'team',
        kind: 'costCents',
        amount: cap,
        state: 'reserved',
      });
      expect(statusFor(persistence, teamId, 'team', 'costCents').reserved).toBe(cap);

      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'team', kind: 'costCents', amount: 1 }],
          purpose: 'over cap',
          now: '2026-07-23T00:00:01.000Z',
        }),
      ).toThrow('Team budget exceeded');
      persistence.close();
    });

    it('keeps accounting reservations without enforcing caps in unlimited mode', () => {
      const { persistence } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      const team = persistence.getTeam(teamId);
      persistence.updateTeamPolicy(
        teamId,
        { ...team.policy, budgetMode: 'unlimited' },
        team.revision,
      );

      const amount = teamCap('costCents') + 1_000_000;
      expect(
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'team', kind: 'costCents', amount }],
          purpose: 'unlimited work',
          now: '2026-07-23T00:00:00.000Z',
        }),
      ).toMatchObject([{ amount, state: 'reserved' }]);
      expect(statusFor(persistence, teamId, 'team', 'costCents').reserved).toBe(amount);
      persistence.close();
    });

    it('rolls back every entry when a later entry in the batch violates its cap', () => {
      const { persistence, path } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);

      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [
            { scope: 'team', kind: 'costCents', amount: 100 },
            { scope: 'team', kind: 'tokens', amount: teamCap('tokens') + 1 },
          ],
          purpose: 'partial violation',
          now: '2026-07-23T00:00:00.000Z',
        }),
      ).toThrow('Team budget exceeded');

      expect(statusFor(persistence, teamId, 'team', 'costCents').reserved).toBe(0);
      expect(statusFor(persistence, teamId, 'team', 'tokens').reserved).toBe(0);
      persistence.close();
    });

    it('requires an agentId for worker-scope reservations (CHECK constraint)', () => {
      const { persistence } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'worker', kind: 'costCents', amount: 10 }],
          purpose: 'missing agent',
          now: '2026-07-23T00:00:00.000Z',
        }),
      ).toThrow();
      expect(statusFor(persistence, teamId, 'worker', 'costCents').reserved).toBe(0);
      persistence.close();
    });

    it('settles with and without actuals, releases, and rejects re-settlement', () => {
      const { persistence } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      const reservations = persistence.reserveTeamBudget({
        teamId,
        entries: [
          { scope: 'team', kind: 'costCents', amount: 100 },
          { scope: 'team', kind: 'timeMs', amount: 200 },
          { scope: 'team', kind: 'toolCalls', amount: 5 },
          { scope: 'worker', kind: 'tokens', amount: 400, agentId: workerId },
        ],
        purpose: 'work',
        now: '2026-07-23T00:00:00.000Z',
      });
      const costReservation = reservations[0]!;
      const timeReservation = reservations[1]!;
      const releaseReservation = reservations[2]!;
      const workerReservation = reservations[3]!;

      const settled = persistence.settleTeamBudget({
        reservationIds: [costReservation.id, timeReservation.id, workerReservation.id],
        actuals: { [costReservation.id]: 80 },
        now: '2026-07-23T00:01:00.000Z',
      });
      expect(settled.map((row) => row.settledAmount)).toEqual([80, 200, 400]);
      expect(settled.every((row) => row.state === 'settled')).toBe(true);

      const released = persistence.releaseTeamBudget({
        reservationIds: [releaseReservation.id],
        now: '2026-07-23T00:02:00.000Z',
      });
      expect(released[0]).toMatchObject({ state: 'released', settledAmount: null });

      expect(() =>
        persistence.settleTeamBudget({
          reservationIds: [costReservation.id],
          now: '2026-07-23T00:03:00.000Z',
        }),
      ).toThrow('Invalid budget reservation transition');

      expect(persistence.getTeamUsageTotals(teamId)).toEqual({
        costCents: 80,
        // Reserved for the Worker alone here, so it is no part of the Team's own amount.
        tokens: 0,
        timeMs: 200,
        toolCalls: 0,
      });
      expect(persistence.getWorkerUsageTotals(workerId)).toEqual({
        costCents: 0,
        tokens: 400,
        timeMs: 0,
        toolCalls: 0,
      });
      persistence.close();
    });

    it('reflects both committed and reserved amounts in the budget status', () => {
      const { persistence } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      const mixed = persistence.reserveTeamBudget({
        teamId,
        entries: [
          { scope: 'team', kind: 'costCents', amount: 100 },
          { scope: 'team', kind: 'timeMs', amount: 300 },
        ],
        purpose: 'mixed',
        now: '2026-07-23T00:00:00.000Z',
      });
      const settleRow = mixed[1]!;
      persistence.settleTeamBudget({
        reservationIds: [settleRow.id],
        actuals: { [settleRow.id]: 150 },
        now: '2026-07-23T00:01:00.000Z',
      });
      expect(statusFor(persistence, teamId, 'team', 'costCents')).toMatchObject({
        reserved: 100,
        committed: 0,
      });
      expect(statusFor(persistence, teamId, 'team', 'timeMs')).toMatchObject({
        reserved: 0,
        committed: 150,
      });
      persistence.close();
    });

    it('creates a delivery whose id matches the domain hash and advances to acked', () => {
      const { persistence, path } = createPersistence();
      const { teamId, leaderId, workerId } = buildActiveTeam(persistence);
      const message = persistence.createTeamMessage({
        teamId,
        sourceAgentId: leaderId,
        targetAgentId: workerId,
        content: 'Please implement.',
      });

      const created = persistence.createTeamDelivery({
        messageId: message.id,
        now: '2026-07-23T00:00:00.000Z',
      });
      expect(created.deliveryId).toBe(
        teamDeliveryId({ teamId, messageId: message.id, targetAgentId: workerId }),
      );
      expect(created).toMatchObject({ state: 'persisted', attempt: 0, revision: 1 });

      const dispatched = persistence.transitionTeamDelivery({
        messageId: message.id,
        to: 'dispatched',
        now: '2026-07-23T00:00:01.000Z',
      });
      expect(dispatched).toMatchObject({ state: 'dispatched', attempt: 1, revision: 2 });
      expect(dispatched.dispatchedAt).toBe('2026-07-23T00:00:01.000Z');

      const acked = persistence.transitionTeamDelivery({
        messageId: message.id,
        to: 'acked',
        now: '2026-07-23T00:00:02.000Z',
      });
      expect(acked).toMatchObject({ state: 'acked', attempt: 1, revision: 3 });
      expect(acked.ackedAt).toBe('2026-07-23T00:00:02.000Z');

      expect(() =>
        persistence.transitionTeamDelivery({
          messageId: message.id,
          to: 'dispatched',
          now: '2026-07-23T00:00:03.000Z',
        }),
      ).toThrow('Invalid team delivery transition');

      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamSnapshot(teamId).deliveries).toMatchObject([
        { messageId: message.id, state: 'acked', attempt: 1 },
      ]);
      reopened.close();
    });

    it('increments the attempt on retry and rejects retries past the max attempts', () => {
      const { persistence } = createPersistence();
      const { teamId, leaderId, workerId } = buildActiveTeam(persistence);
      const message = persistence.createTeamMessage({
        teamId,
        sourceAgentId: leaderId,
        targetAgentId: workerId,
        content: 'Retry me.',
      });
      persistence.createTeamDelivery({ messageId: message.id, now: '2026-07-23T00:00:00.000Z' });

      const cycle = (to: 'dispatched' | 'timedOut', at: string): number =>
        persistence.transitionTeamDelivery({ messageId: message.id, to, now: at, error: 'timeout' })
          .attempt;

      expect(cycle('dispatched', '2026-07-23T00:00:01.000Z')).toBe(1);
      expect(cycle('timedOut', '2026-07-23T00:00:02.000Z')).toBe(1);
      expect(cycle('dispatched', '2026-07-23T00:00:03.000Z')).toBe(2);
      expect(cycle('timedOut', '2026-07-23T00:00:04.000Z')).toBe(2);
      expect(cycle('dispatched', '2026-07-23T00:00:05.000Z')).toBe(3);
      expect(cycle('timedOut', '2026-07-23T00:00:06.000Z')).toBe(3);
      expect(() => cycle('dispatched', '2026-07-23T00:00:07.000Z')).toThrow(
        'Team delivery retry limit exceeded',
      );
      expect(persistence.getTeamDelivery(message.id)?.state).toBe('timedOut');
      persistence.close();
    });

    it('persists the app-wide Worker concurrency limit, defaulting to 50 and bounded to 1-100', () => {
      const { persistence, path } = createPersistence();
      expect(persistence.getTeamMaxConcurrentExecutions()).toBe(50);
      persistence.setTeamMaxConcurrentExecutions(72);
      expect(() => persistence.setTeamMaxConcurrentExecutions(0)).toThrow();
      expect(() => persistence.setTeamMaxConcurrentExecutions(101)).toThrow();
      expect(() => persistence.setTeamMaxConcurrentExecutions(2.5)).toThrow();
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTeamMaxConcurrentExecutions()).toBe(72);
      reopened.close();
    });

    it('sizes spawn slots and the Team budget to the concurrency limits', () => {
      const { persistence } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      expect(persistence.getTeam(teamId).policy.maxConcurrentExecutions).toBe(50);
      // 50 Workers starting at once fit both the global and the Team spawn pool.
      const spawns = persistence.reserveTeamBudget({
        teamId,
        entries: Array.from({ length: 50 }, () => [
          { scope: 'global' as const, kind: 'spawnSlots' as const, amount: 1 },
          { scope: 'team' as const, kind: 'spawnSlots' as const, amount: 1 },
        ]).flat(),
        purpose: 'spawn-50',
        now: '2026-10-18T00:00:00.000Z',
      });
      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'team', kind: 'spawnSlots', amount: 1 }],
          purpose: 'spawn-51',
          now: '2026-10-18T00:00:00.000Z',
        }),
      ).toThrow(/team\/spawnSlots/);
      persistence.releaseTeamBudget({
        reservationIds: spawns.map(({ id }) => id),
        now: '2026-10-18T00:00:00.000Z',
      });
      // 50 running executions reserve 10 tool calls each; the old fixed Team cap (200) held 20.
      persistence.reserveTeamBudget({
        teamId,
        entries: [{ scope: 'team', kind: 'toolCalls', amount: 500 }],
        purpose: 'execution-50',
        now: '2026-10-18T00:00:00.000Z',
      });
      // A lowered setting never shrinks the start-up pool below what was stored (24 global, 8 per
      // Team): starting is not running, and a hire that finds the pool full fails, not waits.
      persistence.setTeamMaxConcurrentExecutions(1);
      const lowered = persistence.reserveTeamBudget({
        teamId,
        entries: [
          { scope: 'global', kind: 'spawnSlots', amount: 8 },
          { scope: 'team', kind: 'spawnSlots', amount: 8 },
        ],
        purpose: 'spawn-8-at-limit-1',
        now: '2026-10-18T00:00:00.000Z',
      });
      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'team', kind: 'spawnSlots', amount: 1 }],
          purpose: 'spawn-9',
          now: '2026-10-18T00:00:00.000Z',
        }),
      ).toThrow(/team\/spawnSlots/);
      persistence.releaseTeamBudget({
        reservationIds: lowered.map(({ id }) => id),
        now: '2026-10-18T00:00:00.000Z',
      });
      persistence.reserveTeamBudget({
        teamId,
        entries: [{ scope: 'global', kind: 'spawnSlots', amount: 24 }],
        purpose: 'spawn-24-at-limit-1',
        now: '2026-10-18T00:00:00.000Z',
      });
      expect(() =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'global', kind: 'spawnSlots', amount: 1 }],
          purpose: 'spawn-25',
          now: '2026-10-18T00:00:00.000Z',
        }),
      ).toThrow(/global\/spawnSlots/);
      persistence.close();
    });

    it('keeps a Team budget at the size it reached when its concurrency is lowered mid-run', () => {
      const { persistence, path } = createPersistence();
      const { teamId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);
      const setConcurrency = (maxConcurrentExecutions: number) => {
        const team = persistence.getTeam(teamId);
        persistence.updateTeamPolicy(
          teamId,
          { ...team.policy, maxConcurrentExecutions },
          team.revision,
        );
      };
      const reserve = (amount: number, purpose: string) =>
        persistence.reserveTeamBudget({
          teamId,
          entries: [{ scope: 'team', kind: 'timeMs', amount }],
          purpose,
          now: '2026-10-18T00:00:00.000Z',
        });
      setConcurrency(80);
      // 10,000,000 ms of Worker time used at 80, far beyond what 8 Workers' budget (3,600,000) holds.
      persistence.settleTeamBudget({
        reservationIds: reserve(10_000_000, 'used').map(({ id }) => id),
        now: '2026-10-18T00:00:00.000Z',
      });
      setConcurrency(8);
      expect(statusFor(persistence, teamId, 'team', 'timeMs').cap).toBe(36_000_000);
      expect(reserve(60_000, 'after lowering')).toHaveLength(1);
      // Raising again never goes below the size already reached either.
      setConcurrency(20);
      expect(statusFor(persistence, teamId, 'team', 'timeMs').cap).toBe(36_000_000);
      // A start-up lease still follows the lowered policy (but not below the stored 8).
      expect(statusFor(persistence, teamId, 'team', 'spawnSlots').cap).toBe(20);
      persistence.close();
    });

    it('records and transitions a worker worktree', () => {
      const { persistence } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      persistence.transitionTeamState(teamId, 'paused');
      const secondWorker = persistence.registerTeamWorker({
        teamId,
        role: 'reviewer',
        objective: 'Review the slice.',
        parentCapabilityCeiling: emptyCeiling,
        contextInheritancePolicy: 'summary',
      });
      const baseHead = 'a'.repeat(40);

      const worktree = persistence.recordWorkerWorktree({
        agentId: workerId,
        path: '/tmp/worktree-1',
        baseHead,
        now: '2026-07-23T00:00:00.000Z',
      });
      expect(worktree).toMatchObject({ agentId: workerId, state: 'created', baseHead });

      expect(
        persistence.transitionWorkerWorktree({
          agentId: workerId,
          to: 'active',
          now: '2026-07-23T00:00:01.000Z',
        }).state,
      ).toBe('active');
      expect(
        persistence.transitionWorkerWorktree({
          agentId: workerId,
          to: 'quarantined',
          reason: 'dirty tree',
          now: '2026-07-23T00:00:02.000Z',
        }),
      ).toMatchObject({ state: 'quarantined', reason: 'dirty tree' });
      expect(() =>
        persistence.transitionWorkerWorktree({
          agentId: workerId,
          to: 'active',
          now: '2026-07-23T00:00:03.000Z',
        }),
      ).toThrow('Invalid worker worktree transition');

      persistence.recordWorkerWorktree({
        agentId: secondWorker.id,
        path: '/tmp/worktree-2',
        baseHead,
        now: '2026-07-23T00:00:04.000Z',
      });
      expect(
        persistence.transitionWorkerWorktree({
          agentId: secondWorker.id,
          to: 'cleaned',
          now: '2026-07-23T00:00:05.000Z',
        }).state,
      ).toBe('cleaned');

      expect(() =>
        persistence.recordWorkerWorktree({
          agentId: secondWorker.id,
          path: '/tmp/short-head',
          baseHead: 'tooshort',
          now: '2026-07-23T00:00:06.000Z',
        }),
      ).toThrow();
      persistence.close();
    });

    it('persists a worktree lifecycle for each writable Mission execution', () => {
      const { persistence } = createPersistence();
      const { teamId, leaderId, workerId } = buildActiveTeam(persistence, {
        writeCapable: true,
      });
      const mission = persistence.createTeamMission({
        teamId,
        createdByAgentId: leaderId,
        objective: 'isolated write',
        doneCriteria: ['integrated'],
        steps: [
          {
            workerId,
            objective: 'write',
            doneCriteria: ['written'],
            access: 'workspace-write',
          },
          {
            workerId,
            objective: 'verify',
            doneCriteria: ['verified'],
            access: 'read-only',
          },
        ],
        now: '2026-07-31T00:00:00.000Z',
      });
      const executionId = mission.steps[0]!.executionId;
      const baseHead = 'a'.repeat(40);
      const workerHead = 'b'.repeat(40);
      const integratedHead = 'c'.repeat(40);

      expect(
        persistence.recordTeamMissionWorktree({
          executionId,
          agentId: workerId,
          repoPath: '/tmp/repo',
          path: '/tmp/worktrees/execution-1',
          baseHead,
          now: '2026-07-31T00:00:01.000Z',
        }),
      ).toMatchObject({ executionId, state: 'created', baseHead });
      persistence.updateTeamMissionWorktree({
        executionId,
        to: 'active',
        now: '2026-07-31T00:00:02.000Z',
      });
      expect(() =>
        persistence.updateTeamMissionWorktree({
          executionId,
          to: 'ready',
          now: '2026-07-31T00:00:03.000Z',
        }),
      ).toThrow('requires workerHead');
      expect(
        persistence.updateTeamMissionWorktree({
          executionId,
          to: 'ready',
          workerHead,
          changedFiles: ['src/change.ts'],
          now: '2026-07-31T00:00:04.000Z',
        }),
      ).toMatchObject({ state: 'ready', workerHead, changedFiles: ['src/change.ts'] });
      persistence.updateTeamMissionWorktree({
        executionId,
        to: 'integrated',
        integratedHead,
        now: '2026-07-31T00:00:05.000Z',
      });
      expect(
        persistence.updateTeamMissionWorktree({
          executionId,
          to: 'cleaned',
          reason: null,
          now: '2026-07-31T00:00:06.000Z',
        }),
      ).toMatchObject({ state: 'cleaned', integratedHead, reason: null });
      persistence.close();
    });

    it('sets a worker current activity and persists write capability', () => {
      const { persistence } = createPersistence();
      const { workerId } = buildActiveTeam(persistence, { writeCapable: true });
      const updated = persistence.setWorkerCurrentActivity(
        workerId,
        'writing tests',
        '2026-07-23T00:00:00.000Z',
      );
      expect(updated).toMatchObject({ writeCapable: true, currentActivity: 'writing tests' });
      expect(
        persistence.setWorkerCurrentActivity(workerId, null, '2026-07-23T00:00:01.000Z')
          .currentActivity,
      ).toBeNull();
      persistence.close();
    });

    it('recovers active teams, workers, threads, and deliveries on startup', () => {
      const { persistence } = createPersistence();
      const { teamId, leaderId, workerId } = buildActiveTeam(persistence);
      persistence.transitionWorkerState(workerId, 'spawning');
      persistence.transitionWorkerState(workerId, 'ready');
      persistence.transitionWorkerState(workerId, 'busy');
      const message = persistence.createTeamMessage({
        teamId,
        sourceAgentId: leaderId,
        targetAgentId: workerId,
        content: 'Work please.',
      });
      persistence.createTeamDelivery({ messageId: message.id, now: '2026-07-23T00:00:00.000Z' });
      persistence.transitionTeamDelivery({
        messageId: message.id,
        to: 'dispatched',
        now: '2026-07-23T00:00:01.000Z',
      });
      persistence.reserveTeamBudget({
        teamId,
        entries: [{ scope: 'team', kind: 'tokens', amount: 100 }],
        purpose: 'interrupted worker execution',
        now: '2026-07-23T00:00:02.000Z',
      });
      expect(statusFor(persistence, teamId, 'team', 'tokens').reserved).toBe(100);

      const counts = persistence.recoverTeamsOnStartup('2026-07-23T01:00:00.000Z');
      expect(counts).toEqual({ teams: 1, workers: 1, threads: 1, deliveries: 1 });

      const snapshot = persistence.getTeamSnapshot(teamId);
      expect(snapshot.team.state).toBe('paused');
      expect(snapshot.agents.find((agent) => agent.id === workerId)?.state).toBe('stopped');
      expect(snapshot.deliveries[0]?.state).toBe('timedOut');
      expect(persistence.getTeamDelivery(message.id)?.state).toBe('timedOut');
      expect(statusFor(persistence, teamId, 'team', 'tokens').reserved).toBe(0);
      persistence.close();
    });

    it('execution budget settles both scopes with usage and estimate fallback only once', () => {
      const { persistence, path } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);
      const settle = vi.spyOn(persistence, 'settleTeamBudget');
      const release = vi.spyOn(persistence, 'releaseTeamBudget');
      try {
        const budget = reserveTeamExecutionBudget(persistence, {
          teamId,
          workerId,
          purpose: 'execution',
          now: () => '2026-10-24T00:00:00Z',
        });
        budget.settle({ costCents: 0, tokens: 7 });
        const usage = { costCents: 0, tokens: 7, timeMs: 60_000, toolCalls: 10 };
        // The same amount is reserved for the Team and for the Worker, and counts once.
        expect(persistence.getTeamUsageTotals(teamId)).toEqual(usage);
        expect(statusFor(persistence, teamId, 'team', 'tokens').committed).toBe(7);
        expect(persistence.getWorkerUsageTotals(workerId)).toEqual(usage);
        budget.release();
        budget.release();
        expect(() => budget.settle()).toThrow('already settled');
        expect(settle).toHaveBeenCalledTimes(1);
        expect(release).not.toHaveBeenCalled();
        expect(
          persistence.getTeamBudgetStatus(teamId).every(({ reserved }) => reserved === 0),
        ).toBe(true);
      } finally {
        persistence.close();
      }
    });

    it('execution budget remains pending after an atomic settle rollback and can be released', () => {
      const { persistence, path } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);
      try {
        const budget = reserveTeamExecutionBudget(persistence, {
          teamId,
          workerId,
          purpose: 'execution',
          now: () => '2026-10-24T00:00:00Z',
        });
        // costCents is written before tokens: the later invalid amount must roll back the whole batch.
        expect(() => budget.settle({ costCents: 2, tokens: 1.5 })).toThrow(
          'Invalid settled amount',
        );
        const statuses = persistence.getTeamBudgetStatus(teamId);
        expect(statuses.every(({ committed }) => committed === 0)).toBe(true);
        expect(
          statuses
            .filter(({ scope, kind }) => scope !== 'global' && kind !== 'spawnSlots')
            .every(({ reserved }) => reserved > 0),
        ).toBe(true);
        const release = vi.spyOn(persistence, 'releaseTeamBudget');
        budget.release();
        budget.release();
        expect(() => budget.settle()).toThrow('already released');
        expect(release).toHaveBeenCalledTimes(1);
        expect(
          persistence.getTeamBudgetStatus(teamId).every(({ reserved }) => reserved === 0),
        ).toBe(true);
      } finally {
        persistence.close();
      }
    });

    it('execution budget retries a failed release by itself without repeating a successful terminal write', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { persistence } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      try {
        const budget = reserveTeamExecutionBudget(persistence, {
          teamId,
          workerId,
          purpose: 'execution',
          now: () => '2026-10-24T00:00:00Z',
        });
        const settle = vi.spyOn(persistence, 'settleTeamBudget');
        const release = vi.spyOn(persistence, 'releaseTeamBudget').mockImplementationOnce(() => {
          throw new Error('release transaction rejected');
        });
        // 担当の後始末の途中で呼ばれるので、投げずに後で書き直す。
        expect(() => budget.release()).not.toThrow();
        expect(statusFor(persistence, teamId, 'team', 'tokens').reserved).toBe(20_000);
        vi.advanceTimersByTime(30_000);
        budget.release();
        expect(() => budget.settle()).toThrow('already released');
        expect(settle).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(2);
        expect(
          persistence.getTeamBudgetStatus(teamId).every(({ reserved }) => reserved === 0),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
        persistence.close();
      }
    });

    it('execution budget scopes with the same purpose terminate independently', () => {
      const { persistence, path } = createPersistence();
      const { teamId, workerId } = buildActiveTeam(persistence);
      useLegacyBudget(path, teamId);
      try {
        const input = {
          teamId,
          workerId,
          purpose: 'same execution',
          now: () => '2026-10-24T00:00:00Z',
        };
        const first = reserveTeamExecutionBudget(persistence, input);
        const second = reserveTeamExecutionBudget(persistence, input);
        first.settle({ tokens: 3 });
        expect(statusFor(persistence, teamId, 'team', 'tokens').reserved).toBe(20_000);
        second.release();
        expect(persistence.getTeamUsageTotals(teamId).tokens).toBe(3);
        expect(statusFor(persistence, teamId, 'team', 'tokens').committed).toBe(3);
        expect(persistence.getWorkerUsageTotals(workerId).tokens).toBe(3);
        expect(
          persistence.getTeamBudgetStatus(teamId).every(({ reserved }) => reserved === 0),
        ).toBe(true);
      } finally {
        persistence.close();
      }
    });

    it('exposes the delivery conflict guard as a typed error', () => {
      expect(new TeamConflictError()).toBeInstanceOf(Error);
    });
  });
else
  describe('team coordinator persistence Electron ABI bridge', () => {
    it('runs the Team coordinator SQLite suite with Electron', () => {
      const result = spawnSync(
        electronTestExecutablePath(),
        [
          join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
          'run',
          'src/main/team-coordinator-persistence.test.ts',
        ],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SPRINT_CODER_ELECTRON_DB_TEST: '1' },
          timeout: 60_000,
        },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    }, 65_000);
  });
