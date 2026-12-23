import { DEFAULT_TEAM_BUDGET_LIMITS } from '@sprint-coder/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  openLimitDatabase,
  soon,
} from './team-limit-test-fixture';

afterEach(cleanUpLimitFixtures);

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('上限の数え方の切り替え', () => {
    it('新しい Team は、最初から使った量で止める', async () => {
      const { persistence } = openLimitDatabase();
      const task = persistence.createTask('新しい');
      expect(persistence.promoteTaskToTeam(task.id).budget).toMatchObject({
        rule: 2,
        team: { tokens: 200_000_000, toolCalls: 20_000 },
        work: { tokens: 20_000_000, toolCalls: 2_000 },
      });
    });

    it('前からある Team は、開き直しても数字と上限の決め方が変わらない', async () => {
      const mine = {
        ...DEFAULT_TEAM_BUDGET_LIMITS,
        team: { ...DEFAULT_TEAM_BUDGET_LIMITS.team, tokens: 777 },
      };
      const f = await limitedTeam({ budget: mine });
      const before = f.persistence.getTeam(f.teamId);
      f.close();
      const { persistence } = openLimitDatabase(f.path);
      persistence.recoverTeamsOnStartup(new Date().toISOString());
      const after = persistence.getTeam(f.teamId);
      expect(after.budget).toEqual(mine);
      expect(after.policy).toEqual(before.policy);
      expect(f.coordinatorOn(persistence, f.runtime).get(f.taskId)!.limits).toMatchObject({
        rule: 1,
        switchTo: {
          limit: { tokens: 777 },
          workLimit: { tokens: 20_000_000 },
          currentTimeMs: expect.any(Number),
        },
      });
    }, 70_000);

    it('前の数え方の上限に届くと待ち、切り替えると、それまでの分を数えずに続く', async () => {
      const f = await limitedTeam({ workers: 2, budget: DEFAULT_TEAM_BUDGET_LIMITS });
      const reserved = f.persistence.reserveTeamBudget({
        teamId: f.teamId,
        entries: [
          {
            scope: 'team',
            kind: 'timeMs',
            amount: f.persistence
              .getTeamBudgetStatus(f.teamId)
              .find(({ scope, kind }) => scope === 'team' && kind === 'timeMs')!.cap,
          },
        ],
        purpose: 'earlier work',
        now: new Date().toISOString(),
      });
      f.persistence.settleTeamBudget({
        reservationIds: reserved.map(({ id }) => id),
        now: new Date().toISOString(),
      });
      const { executionId } = await f.coordinator.assignTask({
        taskId: f.taskId,
        targetAgentId: f.workers[0]!,
        content: '待つ仕事',
        doneCriteria: ['できている'],
      });
      await soon(() => expect(f.summary(executionId).queueReason).toBe('budget'));
      expect(f.detail().limits!.reached).toMatchObject({ raiseTo: null, waitingExecutions: 1 });
      const seen = f.revision();
      await expect(
        f.coordinator.continuePastLimit({
          taskId: f.taskId,
          executionId: null,
          expectedRevision: seen,
        }),
      ).rejects.toThrow('上限');
      await f.coordinator.switchLimitRule({ taskId: f.taskId, expectedRevision: seen });
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      expect(f.detail().limits).toMatchObject({
        rule: 2,
        used: { tokens: 0, toolCalls: 0 },
        reached: null,
        switchTo: null,
      });
      f.runtime.use(f.workers[0]!, 50);
      expect(f.detail().limits!.used.tokens).toBe(50);
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(executionId)).toBe('completed'));
      expect(f.detail().limits!.used.tokens).toBe(50);
    }, 70_000);

    it('「決めない」の間は止めず、「決める」に変えた時は、選ばない限りそれまでの分を数えない', async () => {
      for (const countPastUsage of [undefined, true]) {
        const f = await limitedTeam({ workers: 2, team: { tokens: 5_000 } });
        const { policy } = f.persistence.getTeam(f.teamId);
        const setMode = (budgetMode: 'bounded' | 'unlimited') =>
          f.coordinator.updatePolicy({
            taskId: f.taskId,
            policy: { ...policy, budgetMode },
            expectedRevision: f.revision(),
            ...(countPastUsage === undefined ? {} : { countPastUsage }),
          });
        await setMode('unlimited');
        const id = await f.start();
        f.runtime.use(f.workers[0]!, 50_000, 500);
        expect(f.runtime.stops).toEqual([]);
        expect(f.detail().limits).toMatchObject({ bounded: false, reached: null });
        await setMode('bounded');
        if (countPastUsage === true) {
          expect(f.detail().limits!.reached).not.toBeNull();
          f.runtime.use(f.workers[0]!, 50_001, 500);
          await soon(() => expect(f.state(id)).toBe('waiting_resume'));
        } else {
          expect(f.detail().limits).toMatchObject({ reached: null, used: { tokens: 0 } });
          f.runtime.use(f.workers[0]!, 50_100, 505);
          expect(f.summary(id).limit!.used).toMatchObject({ tokens: 100, toolCalls: 5 });
          f.runtime.finish(f.workers[0]!);
          await soon(() => expect(f.state(id)).toBe('completed'));
        }
      }
    }, 70_000);

    it('50 人が同時に使っても、超えるのは 1 人ずつの知らせ 1 回分まで', async () => {
      const f = await limitedTeam({ workers: 50, team: { tokens: 10_000 } });
      await f.coordinator.updatePolicy({
        taskId: f.taskId,
        policy: { ...f.persistence.getTeam(f.teamId).policy, maxConcurrentExecutions: 50 },
        expectedRevision: f.revision(),
      });
      const ids: string[] = [];
      for (const worker of f.workers) {
        const { executionId } = await f.coordinator.assignTask({
          taskId: f.taskId,
          targetAgentId: worker,
          content: '同時に',
          doneCriteria: ['できている'],
        });
        ids.push(executionId);
      }
      await soon(() => expect(f.runtime.inputs.length).toBeGreaterThanOrEqual(30));
      const perReport = 90;
      for (let round = 1; round <= 10; round += 1) {
        for (const worker of f.workers)
          if (f.runtime.isRunning(worker)) f.runtime.use(worker, round * perReport);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      await soon(() => expect(f.workers.some((worker) => f.runtime.isRunning(worker))).toBe(false));
      const { used, limit } = f.detail().limits!;
      expect(used.tokens).toBeGreaterThanOrEqual(limit.tokens);
      expect(used.tokens).toBeLessThanOrEqual(limit.tokens + 50 * perReport);
      await soon(() => expect(ids.every((id) => f.state(id) !== 'running')).toBe(true));
    }, 130_000);
  });
else
  describe('上限の数え方の切り替え Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-rule.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
