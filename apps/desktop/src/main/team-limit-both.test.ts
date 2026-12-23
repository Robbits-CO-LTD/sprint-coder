import { DEFAULT_TEAM_BUDGET_LIMITS } from '@sprint-coder/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';

afterEach(cleanUpLimitFixtures);

const press = (f: LimitedTeam, executionId: string | null) =>
  f.coordinator.continuePastLimit({
    taskId: f.taskId,
    executionId,
    expectedRevision: f.revision(),
  });

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('Team の合計の上限と、ほかの条件が重なる時', () => {
    it('1 件の上限にも届いていたら、合計を上げた後に、その 1 件を上げて続けられる', async () => {
      const f = await limitedTeam({ work: { tokens: 1_200 }, team: { tokens: 1_200 } });
      const id = await f.start();
      f.runtime.use(f.workers[0]!, 1_300);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.detail().limits).toMatchObject({ stoppedExecutions: 0 });
      expect(f.summary(id).limit!.stopped).toMatchObject({ scope: 'work', kind: 'tokens' });
      // 先に 1 件の方を押しても、上限だけが上がる事は無い。
      expect(f.summary(id).limit!.stopped!.blockedReason).toContain('Team全体の上限');
      await expect(press(f, id)).rejects.toThrow('Team全体の上限');
      expect(f.summary(id).limit!.limit.tokens).toBe(1_200);
      await press(f, null);
      expect(f.summary(id).limit!.stopped).toMatchObject({ scope: 'work', blockedReason: null });
      await press(f, id);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(id)).toBe('completed'));
    }, 70_000);

    it('「使った分も含める」では、前に除いた分も入る', async () => {
      const f = await limitedTeam({ work: { tokens: 1_000_000 } });
      await f.start();
      const { policy } = f.persistence.getTeam(f.teamId);
      const setMode = (budgetMode: 'bounded' | 'unlimited', countPastUsage = false) =>
        f.coordinator.updatePolicy({
          taskId: f.taskId,
          policy: { ...policy, budgetMode },
          expectedRevision: f.revision(),
          countPastUsage,
        });
      f.runtime.use(f.workers[0]!, 5_000);
      await setMode('unlimited');
      await setMode('bounded');
      f.runtime.use(f.workers[0]!, 7_000);
      expect(f.detail().limits!.used.tokens).toBe(2_000);
      await setMode('unlimited');
      await setMode('bounded', true);
      expect(f.detail().limits!.used.tokens).toBe(7_000);
    }, 70_000);

    it('上限に届いた Team への直接の依頼は、文を残さず、理由を付けて断る', async () => {
      const f = await limitedTeam({ workers: 2, team: { tokens: 500 } });
      const id = await f.start();
      f.runtime.use(f.workers[0]!, 600);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      const before = f.detail().messages.length;
      await expect(
        f.coordinator.sendToWorker({
          taskId: f.taskId,
          targetAgentId: f.workers[1]!,
          content: '見て',
        }),
      ).rejects.toThrow('上げて続ける');
      expect(f.detail().messages).toHaveLength(before);
    }, 70_000);

    it('前の数え方では、直接の依頼の見積りで埋まっただけなら上限と言わず、終われば順番待ちが始まる', async () => {
      const f = await limitedTeam({ workers: 2, budget: DEFAULT_TEAM_BUDGET_LIMITS });
      const cap = f.persistence
        .getTeamBudgetStatus(f.teamId)
        .find(({ scope, kind }) => scope === 'team' && kind === 'toolCalls')!.cap;
      const now = new Date().toISOString();
      const earlier = f.persistence.reserveTeamBudget({
        teamId: f.teamId,
        entries: [{ scope: 'team', kind: 'toolCalls', amount: cap - 15 }],
        purpose: 'earlier work',
        now,
      });
      f.persistence.settleTeamBudget({ reservationIds: earlier.map(({ id }) => id), now });
      const sent = f.coordinator.sendToWorker({
        taskId: f.taskId,
        targetAgentId: f.workers[0]!,
        content: '見て',
      });
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      const { executionId } = await f.coordinator.assignTask({
        taskId: f.taskId,
        targetAgentId: f.workers[1]!,
        content: '待つ仕事',
        doneCriteria: ['できている'],
      });
      await soon(() => expect(f.state(executionId)).toBe('queued'));
      expect(f.detail().limits!.reached).toBeNull();
      expect(f.coordinator.teamLimitNotice(f.taskId)).toBeNull();
      expect(f.runtime.isRunning(f.workers[1]!)).toBe(false);
      f.runtime.finish(f.workers[0]!);
      await sent;
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.state(executionId)).toBe('completed'));
    }, 70_000);
  });
else
  describe('Team の合計の上限と、ほかの条件が重なる時 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-both.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
